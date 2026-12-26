//! The regular expressions of response rules, and the globs, which become one.
//!
//! The syntax is RE2's, as in the web app: there `\w`, `\d`, `\s` and `\b` are
//! about ASCII, while the `regex` crate reads them as all of Unicode.
//!
//! Patterns run on whatever anyone sends, so what those of a request may take
//! together is limited ([`WORK`]). That is counted, not timed: the same request
//! gets the same answer. The threads that serve all accounts search only for a
//! moment ([`Searches`]); what takes longer is searched again apart from the
//! request ([`Wanted`], `Bodies::search_turn`).

use std::cell::Cell;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use regex_automata::hybrid::LazyStateID;
use regex_automata::hybrid::dfa::{Cache, Config, DFA};
use regex_automata::nfa::thompson::{self, NFA, WhichCaptures};
use regex_automata::util::prefilter::Prefilter;
use regex_automata::{Input, MatchKind, Span};
use regex_syntax::ast::{self, Ast, ClassAsciiKind, ClassPerlKind, ClassSet, ClassSetItem};
use regex_syntax::hir::literal::Extractor;
use regex_syntax::hir::translate::Translator;
use regex_syntax::hir::{Hir, HirKind};

use super::rules::RuleCondition;

/// How many patterns an endpoint may have. The web app saves no more
/// (`MAX_RESPONSE_PATTERNS` in `lib/rules.ts`); of a row that has more all the
/// same, the rest never match.
pub const MAX_PATTERNS: usize = 50;
/// What the patterns of a request may take, in bytes of text read (1 to 2 ns
/// each, and up to 4 in short texts). 50 ordinary patterns take a fifth of it at
/// most on a body of 1 MB.
const WORK: u64 = 300_000_000;
/// How long a request's patterns are searched for on the threads that serve all
/// accounts. 50 ordinary ones take a tenth of it on 10 KB.
const BRIEF: Duration = Duration::from_millis(5);
/// The work of a step of a search that was not made before, for each pattern
/// and for each of the places in it that a match may be at.
const STEP_WORK: u64 = 100;
const PLACE_WORK: u64 = 5;
/// The work of starting a search.
const START_WORK: u64 = 2_000;
/// After this much a search is tried from the other end of the text.
const TRY_WORK: u64 = 4_000_000;
/// The steps that a search has made are kept up to this.
const STEPS_BYTES: usize = 1024 * 1024;
/// The largest compiled pattern: an ordinary one takes 1 to 5 KB, and a class
/// such as `\pL` 15 KB. The web app refuses what may take more than three
/// quarters of it (`receiverSizeProblem()`); it can only estimate.
const PATTERN_BYTES: usize = 128 * 1024;
/// The most characters that the ranges of a pattern with `(?i)` may have. The web
/// app saves less for all patterns of an endpoint (`MAX_COMPILE_COST`).
const FOLDED: u64 = 2_000_000;
/// What a class such as `\pL` counts for.
const FOLDED_CLASS: u64 = 12_000;
/// Compiled patterns are kept up to this for all of the process.
const KEPT_BYTES: usize = 24 * 1024 * 1024;
/// What one takes beside its own bytes and those of its source.
const OVERHEAD: usize = 2 * 1024;
/// The most of the texts in a request, other than its body, that [`Wanted`] has.
const WANTED_BYTES: usize = 4 * 1024 * 1024;

/// Whether the conditions with a pattern hold for a request.
pub type Found = HashMap<RuleCondition, bool>;

/// The searches of a request for the patterns of its rules.
pub struct Searches {
    /// Those made before, apart from the request.
    found: Found,
    time: Option<Duration>,
    limit: u64,
    work: Cell<u64>,
    taken: Cell<Duration>,
    cut: Cell<bool>,
}

impl Searches {
    /// For a thread that serves all accounts.
    pub fn brief(found: Found) -> Self {
        Self {
            time: Some(BRIEF),
            ..Self::all(found)
        }
    }

    pub(super) fn all(found: Found) -> Self {
        Self {
            found,
            time: None,
            limit: WORK,
            work: Cell::new(0),
            taken: Cell::default(),
            cut: Cell::new(false),
        }
    }

    pub fn known(&self, condition: &RuleCondition) -> Option<bool> {
        self.found.get(condition).copied()
    }

    /// Makes no more.
    pub fn end(&self) {
        self.cut.set(true);
    }

    /// Whether they came to their limit. Then what was found is not all.
    pub fn is_cut(&self) -> bool {
        self.cut.get()
    }

    /// Whether the pattern finds a match anywhere in `text`.
    pub fn search(&self, pattern: &str, text: &str) -> bool {
        let is_late = self.time.is_some_and(|time| self.taken.get() >= time);
        if self.is_cut() || is_late || self.work.get() >= self.limit {
            self.cut.set(true);
            return false;
        }
        let began = Instant::now();
        // One that does not compile never matches.
        let found = match kept(pattern).unwrap_or_else(|| keep(pattern, Pattern::new(pattern))) {
            Some(pattern) => self.find(&pattern, text.as_bytes(), began),
            None => Some(false),
        };
        self.taken.set(self.taken.get() + began.elapsed());
        self.cut.set(found.is_none());
        found.unwrap_or(false)
    }

    /// `None` when it came to the limit.
    fn find(&self, pattern: &Pattern, text: &[u8], began: Instant) -> Option<bool> {
        let until = self
            .time
            .map(|time| began + time.saturating_sub(self.taken.get()));
        let mut from = 0;
        self.worked(START_WORK + text.len() as u64 / 8);
        if let Some(finder) = &pattern.text {
            match finder.find(text, Span::from(0..text.len())) {
                None => return Some(false),
                Some(first) if pattern.begins => from = first.start,
                Some(_) => {}
            }
        }
        let run = |dfa: &Option<DFA>, backwards: bool, limit: u64| {
            let dfa = dfa.as_ref()?;
            let step = STEP_WORK + PLACE_WORK * pattern.places;
            let states = &mut dfa.create_cache();
            let input = Input::new(text).range(from..);
            let bytes = text[from..].iter().copied();
            self.worked(bytes.len() as u64);
            let may_go_on = || {
                self.worked(step);
                self.work.get() <= limit && until.is_none_or(|until| Instant::now() < until)
            };
            if backwards {
                let start = dfa.start_state_reverse(states, &input).ok()?;
                walk(dfa, states, start, bytes.rev(), may_go_on)
            } else {
                let start = dfa.start_state_forward(states, &input).ok()?;
                walk(dfa, states, start, bytes, may_go_on)
            }
        };
        // From one of the ends there is nearly always little to keep track of.
        let (one, other) = match pattern.ends {
            true => (&pattern.backward, &pattern.forward),
            false => (&pattern.forward, &pattern.backward),
        };
        let a_try = || self.limit.min(self.work.get() + TRY_WORK);
        run(one, pattern.ends, a_try())
            .or_else(|| run(other, !pattern.ends, a_try()))
            .or_else(|| run(&pattern.forward, false, self.limit))
    }

    fn worked(&self, work: u64) {
        self.work.set(self.work.get() + work);
    }
}

/// Whether there is a match on the way through `bytes`. `None` when the next
/// step was not made before and may not be.
fn walk(
    dfa: &DFA,
    states: &mut Cache,
    start: LazyStateID,
    bytes: impl Iterator<Item = u8>,
    may_go_on: impl Fn() -> bool,
) -> Option<bool> {
    let mut state = start;
    if state.is_dead() {
        return Some(false);
    }
    for byte in bytes {
        let mut next = dfa.next_state_untagged(states, state, byte);
        // Not made before, a match, or never a match from here on.
        if next.is_tagged() {
            if next.is_unknown() {
                next = may_go_on()
                    .then(|| dfa.next_state(states, state, byte))?
                    .ok()?;
            }
            if next.is_match() || next.is_dead() {
                return Some(next.is_match());
            }
        }
        state = next;
    }
    Some(dfa.next_eoi_state(states, state).ok()?.is_match())
}

/// What the patterns of an endpoint are searched in for a request, taken out of
/// it so that nothing else has to be kept meanwhile.
#[derive(Default)]
pub struct Wanted {
    /// With the text of each: the body, or which of `texts`. One that has none
    /// did not fit.
    patterns: Vec<(RuleCondition, String, Option<Text>)>,
    texts: Vec<String>,
    bytes: usize,
}

#[derive(Clone, Copy)]
enum Text {
    Body,
    Other(usize),
}

impl Wanted {
    /// `text` is where the condition looks, or `None` for the body.
    pub fn add(&mut self, condition: &RuleCondition, pattern: String, text: Option<&str>) {
        let place = |c: &RuleCondition| (c.field.clone(), c.name.clone(), c.path.clone());
        let same = |(other, _, _): &&(RuleCondition, _, _)| place(other) == place(condition);
        let text = match (text, self.patterns.iter().find(same)) {
            (None, _) => Some(Text::Body),
            (Some(_), Some((_, _, text))) => *text,
            (Some(text), None) if self.bytes + text.len() <= WANTED_BYTES => {
                self.bytes += text.len();
                self.texts.push(text.to_owned());
                Some(Text::Other(self.texts.len() - 1))
            }
            _ => None,
        };
        self.patterns.push((condition.clone(), pattern, text));
    }

    /// The memory it takes, about.
    pub fn bytes(&self) -> usize {
        self.bytes + self.patterns.len() * 1024
    }

    /// What holds for the request with this body, and whether that is not all.
    pub fn search(self, body: &str) -> (Found, bool) {
        let searches = Searches::all(Found::new());
        let mut cut = false;
        let mut found = Found::new();
        for (condition, pattern, text) in self.patterns {
            let holds = match text {
                Some(Text::Body) => searches.search(&pattern, body),
                Some(Text::Other(i)) => searches.search(&pattern, &self.texts[i]),
                None => {
                    cut = true;
                    false
                }
            };
            found.insert(condition, holds);
        }
        (found, cut || searches.is_cut())
    }
}

struct Pattern {
    /// Reads the text from its beginning.
    forward: Option<DFA>,
    /// Reads it from its end.
    backward: Option<DFA>,
    /// How many places in the pattern a match may be at.
    places: u64,
    /// Finds a text that each match has, and whether matches begin with it, or
    /// only end with it.
    text: Option<Prefilter>,
    begins: bool,
    ends: bool,
    bytes: usize,
}

impl Pattern {
    fn new(source: &str) -> Option<Self> {
        let hir = hir(source)?;
        let (text, begins, ends) = match text(&hir) {
            Some((text, begins, ends)) => (Some(text), begins, ends),
            None => (None, false, false),
        };
        let mut bytes = 0;
        let mut dfa = |backwards| {
            let nfa = nfa(&hir, backwards)?;
            bytes += nfa.memory_usage();
            let config = Config::new()
                .cache_capacity(STEPS_BYTES)
                .skip_cache_capacity_check(true);
            DFA::builder().configure(config).build_from_nfa(nfa).ok()
        };
        Some(Self {
            forward: Some(dfa(false)?),
            backward: dfa(true),
            places: places(&hir),
            text,
            begins,
            ends: ends && !begins,
            bytes,
        })
    }
}

fn nfa(hir: &Hir, backwards: bool) -> Option<NFA> {
    let limits = thompson::Config::new()
        .nfa_size_limit(Some(PATTERN_BYTES))
        .reverse(backwards)
        .which_captures(WhichCaptures::None);
    NFA::compiler().configure(limits).build_from_hir(hir).ok()
}

fn places(hir: &Hir) -> u64 {
    match hir.kind() {
        HirKind::Literal(it) => it.0.len() as u64,
        HirKind::Repetition(it) => {
            let times = u64::from(it.max.unwrap_or(it.min).max(1));
            times.saturating_mul(1 + places(&it.sub))
        }
        HirKind::Capture(it) => places(&it.sub),
        HirKind::Concat(all) | HirKind::Alternation(all) => {
            let all = all.iter().map(|hir| 1 + places(hir));
            all.fold(0, u64::saturating_add)
        }
        _ => 1,
    }
}

/// Finds a text that every match has: the longest in the pattern. With whether it
/// is its beginning, and its end. Only one text, because what it takes to look
/// for one is known, and counted.
fn text(hir: &Hir) -> Option<(Prefilter, bool, bool)> {
    let parts = match hir.kind() {
        HirKind::Concat(parts) => parts,
        _ => std::slice::from_ref(hir),
    };
    let is_text = |part: &Hir| {
        use HirKind::{Alternation, Class, Literal};
        matches!(part.kind(), Literal(_) | Class(_) | Alternation(_))
    };
    let mut best = (Vec::new(), false, false);
    let mut from = 0;
    while from < parts.len() {
        let len = parts[from..]
            .iter()
            .take_while(|part| is_text(part))
            .count();
        if len > 0 {
            // More than 12 parts make no better text.
            let run = Hir::concat(parts[from..from + len.min(12)].to_vec());
            let mut found = Extractor::new().extract(&run);
            found.optimize_for_prefix_by_preference();
            if let Some([text]) = found.literals()
                && text.len() > best.0.len()
            {
                let text = text.as_bytes().to_vec();
                best = (text, from == 0, from + len == parts.len());
            }
        }
        from += len.max(1);
    }
    // `None` when there is no text.
    let text = Prefilter::new(MatchKind::LeftmostFirst, &[best.0])?;
    Some((text, best.1, best.2))
}

static KEPT: Mutex<Option<Kept>> = Mutex::new(None);

#[derive(Default)]
struct Kept {
    bytes: usize,
    patterns: HashMap<String, Compiled>,
}

/// `None` when the pattern does not compile. That is kept too.
type Compiled = Option<Arc<Pattern>>;

fn kept(pattern: &str) -> Option<Compiled> {
    let kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    kept.as_ref()?.patterns.get(pattern).cloned()
}

fn keep(source: &str, pattern: Option<Pattern>) -> Compiled {
    let takes = OVERHEAD + source.len() + pattern.as_ref().map_or(0, |pattern| pattern.bytes);
    let pattern = pattern.map(Arc::new);
    // Dropped after the lock is free again.
    let _old;
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    let kept = kept.get_or_insert_default();
    if kept.bytes + takes > KEPT_BYTES {
        _old = std::mem::take(kept);
    }
    let before = kept.patterns.insert(source.to_owned(), pattern.clone());
    if before.is_none() {
        kept.bytes += takes;
    }
    pattern
}

/// The pattern as RE2 reads it. `None` as well when it is too large to compile
/// by [`FOLDED`].
fn hir(pattern: &str) -> Option<Hir> {
    let mut ast = ast::parse::Parser::new().parse(pattern).ok()?;
    let mut folded = 0;
    read_as_re2(&mut ast, &mut folded);
    let is_flag = |c: &char| c.is_ascii_alphabetic();
    let mut flags = pattern.split("(?").skip(1);
    let folds = flags.any(|flags| flags.chars().take_while(is_flag).any(|flag| flag == 'i'));
    if folds && folded > FOLDED {
        return None;
    }
    Translator::new().translate(pattern, &ast).ok()
}

/// Makes `\w`, `\d`, `\s` and `\b` those of RE2, and counts the characters that
/// `(?i)` looks at.
fn read_as_re2(ast: &mut Ast, folded: &mut u64) {
    match ast {
        Ast::ClassPerl(class) => *ast = Ast::class_bracketed(ascii_class(class)),
        Ast::ClassBracketed(class) => read_set(&mut class.kind, folded),
        Ast::ClassUnicode(_) => *folded += FOLDED_CLASS,
        Ast::Assertion(look) => {
            use ast::AssertionKind::{NotWordBoundary, WordBoundary};
            if matches!(look.kind, WordBoundary | NotWordBoundary) {
                // (?-u:\b)
                let span = look.span;
                let item = |kind| ast::FlagsItem { span, kind };
                let items = vec![
                    item(ast::FlagsItemKind::Negation),
                    item(ast::FlagsItemKind::Flag(ast::Flag::Unicode)),
                ];
                *ast = Ast::group(ast::Group {
                    span,
                    kind: ast::GroupKind::NonCapturing(ast::Flags { span, items }),
                    ast: Box::new(ast.clone()),
                });
            }
        }
        Ast::Repetition(it) => read_as_re2(&mut it.ast, folded),
        Ast::Group(it) => read_as_re2(&mut it.ast, folded),
        Ast::Alternation(it) => (it.asts.iter_mut()).for_each(|ast| read_as_re2(ast, folded)),
        Ast::Concat(it) => (it.asts.iter_mut()).for_each(|ast| read_as_re2(ast, folded)),
        _ => {}
    }
}

fn read_set(set: &mut ClassSet, folded: &mut u64) {
    match set {
        ClassSet::Item(item) => read_item(item, folded),
        ClassSet::BinaryOp(op) => {
            read_set(&mut op.lhs, folded);
            read_set(&mut op.rhs, folded);
        }
    }
}

fn read_item(item: &mut ClassSetItem, folded: &mut u64) {
    match item {
        ClassSetItem::Perl(class) => {
            *item = ClassSetItem::Bracketed(Box::new(ascii_class(class)));
        }
        ClassSetItem::Bracketed(class) => read_set(&mut class.kind, folded),
        ClassSetItem::Union(union) => {
            union
                .items
                .iter_mut()
                .for_each(|item| read_item(item, folded));
        }
        ClassSetItem::Range(range) => {
            *folded += u64::from(range.end.c) - u64::from(range.start.c);
        }
        ClassSetItem::Unicode(_) => *folded += FOLDED_CLASS,
        _ => {}
    }
}

fn ascii_class(class: &ast::ClassPerl) -> ast::ClassBracketed {
    let span = class.span;
    let named = |kind| {
        let negated = false;
        ClassSetItem::Ascii(ast::ClassAscii {
            span,
            kind,
            negated,
        })
    };
    let literal = |c| {
        let kind = ast::LiteralKind::Verbatim;
        ClassSetItem::Literal(ast::Literal { span, kind, c })
    };
    ast::ClassBracketed {
        span,
        negated: class.negated,
        kind: ClassSet::Item(match class.kind {
            ClassPerlKind::Digit => named(ClassAsciiKind::Digit),
            ClassPerlKind::Word => named(ClassAsciiKind::Word),
            // [[:space:]] has the vertical tab too, and RE2's \s does not.
            ClassPerlKind::Space => ClassSetItem::Union(ast::ClassSetUnion {
                span,
                items: "\t\n\x0c\r ".chars().map(literal).collect(),
            }),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Vector {
        pattern: String,
        accepted: bool,
        #[serde(default)]
        matches: Vec<String>,
        #[serde(default)]
        misses: Vec<String>,
        #[serde(default)]
        in_long_texts: bool,
    }

    /// What the web app saves.
    fn accepted() -> Vec<Vector> {
        let file = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/sdk/conformance/patterns.json"
        ));
        let mut file: serde_json::Value = serde_json::from_str(file).unwrap();
        let vectors: Vec<Vector> = serde_json::from_value(file["vectors"].take()).unwrap();
        vectors.into_iter().filter(|v| v.accepted).collect()
    }

    /// The same numbers below `n` each time.
    fn numbers(n: usize) -> impl Iterator<Item = usize> {
        let mut x = 1_u32;
        std::iter::repeat_with(move || {
            x = x.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (x >> 16) as usize % n
        })
    }

    /// Sentences, and a list of objects.
    fn long_texts(len: usize) -> [String; 2] {
        let words = "the of and a order was sent to café with your new item on Monday by us";
        let words: Vec<&str> = words.split(' ').collect();
        let mut words = numbers(words.len()).map(|i| words[i]);
        let mut texts = [String::new(), String::from("[")];
        while texts[0].len() < len {
            texts[0] += words.next().unwrap();
            texts[0] += [" ", " ", " ", ". ", ", "][texts[0].len() % 5];
        }
        while texts[1].len() < len {
            let (name, note) = (words.next().unwrap(), words.next().unwrap());
            let n = texts[1].len() % 100;
            texts[1] += &format!("{{\"id\":{n},\"name\":\"{name} {note}\",\"ok\":true}},");
        }
        texts
    }

    fn all() -> Searches {
        Searches::all(Found::new())
    }

    /// Whether it matches, and what that took.
    fn search(pattern: &str, text: &str) -> (bool, u64) {
        let searches = all();
        let found = searches.search(pattern, text);
        assert!(!searches.is_cut(), "{pattern}");
        (found, searches.work.get())
    }

    #[test]
    fn what_the_web_app_accepts_runs_here() {
        let vectors = accepted();
        assert!(vectors.len() > 60);
        for Vector {
            pattern,
            matches,
            misses,
            ..
        } in &vectors
        {
            for (texts, expected) in [(matches, true), (misses, false)] {
                for text in texts {
                    assert_eq!(search(pattern, text).0, expected, "{pattern} on {text}");
                }
            }
        }
    }

    #[test]
    fn a_match_is_found_wherever_it_is_in_a_text_of_any_length() {
        let vectors: Vec<Vector> = accepted().into_iter().filter(|v| v.in_long_texts).collect();
        assert!(vectors.len() > 30);
        for len in [
            1_000,
            30_000,
            if cfg!(debug_assertions) {
                50_000
            } else {
                1_000_000
            },
        ] {
            for text in long_texts(len) {
                let mut all = 0;
                for Vector {
                    pattern, matches, ..
                } in &vectors
                {
                    let hit = &matches[0];
                    let at = format!("{pattern} in {len} bytes");
                    assert!(!search(pattern, &text).0, "{at}");
                    assert!(search(pattern, &format!("{hit}\n{text}")).0, "{at}");
                    let last = format!("{text}\n{hit}");
                    let (found, took) = search(pattern, &last);
                    assert!(found, "{at}");
                    all += took;
                }
                // 50 such stay well below the limit, also on 1 MB.
                let rest = (1_000_000 - len as u64) * 9 / 8;
                let each = all / vectors.len() as u64 + rest;
                assert!(each * 50 < WORK / 2, "{each} in {len} bytes");
            }
        }
    }

    /// One that is not found in these letters, and counts for more than reading.
    fn other(i: usize) -> String {
        format!("a[ab]{{40}}x[ab]{{{}}}b", 40 + i)
    }

    fn letters(n: usize) -> String {
        let letters = numbers(2).map(|i| ["a", "b"][i]);
        format!("x{}", letters.take(n).collect::<String>())
    }

    #[test]
    fn the_same_request_takes_the_same_whatever_came_before() {
        let text = letters(2_000);
        let request = |from: usize| {
            let searches = all();
            let found = (from..from + 8).any(|i| searches.search(&other(i), &text));
            assert!(!found && !searches.is_cut());
            searches.work.get()
        };
        let took = request(0);
        assert_eq!(request(0), took);
        // Others, which have to be compiled.
        request(8);
        assert_eq!(request(0), took);
    }

    #[test]
    fn a_search_ends_at_the_limit_of_its_request() {
        let text = letters(100_000);
        let mut searches = all();
        assert_eq!(searches.limit, WORK);
        searches.limit = 10_000_000;
        assert!(!searches.search("[^a]b{30}", &text));
        assert!(!searches.is_cut());
        assert!(!searches.search(&other(0), &text));
        assert!(searches.is_cut());
        let took = searches.work.get();
        assert!((10_000_000..10_100_000).contains(&took), "{took}");
        // Nothing is searched after that.
        assert!(!searches.search("x", &text));
        assert_eq!(searches.work.get(), took);
    }

    #[test]
    fn only_one_text_is_looked_for() {
        let found = |pattern| text(&hir(pattern).unwrap()).map(|(_, begins, ends)| (begins, ends));
        assert_eq!(found("paid|open|void"), None);
        assert_eq!(found("order (paid|open|void)"), Some((true, false)));
        assert_eq!(found("order [0-9]+ paid"), Some((true, false)));
    }

    #[test]
    fn a_pattern_of_many_texts_is_read_and_counted() {
        let texts = "akk|akf|akg|akh|aki|akj|akl|akm|akn|ako|akb|ake|akc|akd|afk|aff\
            |kak|kaf|kag|kah|kai|kaj|kal|kam|kan|kao|kab|kae|kac|kad|fak|faf\
            |kka|kfa|kga|kha|kia|kja|kla|kma|kna|koa|kba|kea|kca|kda|fka|ffa";
        let text = "a".repeat(100_000);
        let (found, took) = search(texts, &text);
        assert!(!found && took >= 100_000, "{took}");
        assert!(search(texts, &format!("{text}kk")).0);
    }

    #[test]
    fn a_brief_search_ends_when_its_time_is_over() {
        let text = letters(100_000);
        let searches = Searches::brief(Found::new());
        assert!(searches.search("x", &text) && !searches.is_cut());
        let began = Instant::now();
        assert!(!searches.search(&other(0), &text));
        assert!(searches.is_cut());
        assert!(searches.work.get() < WORK / 4);
        assert!(began.elapsed() < Duration::from_secs(1));
        // The time is that of all its searches, compiling included.
        let searches = Searches::brief(Found::new());
        let found = (0..5_000).any(|i| searches.search(&format!("^[\\pL\\pN]{{3}}y{i}$"), "-"));
        assert!(!found && searches.is_cut());
    }

    #[test]
    fn what_is_too_large_to_compile_never_matches() {
        let began = Instant::now();
        for i in 0..200 {
            let wide = "[ -\u{10ffff}]".repeat(70);
            assert!(Pattern::new(&format!("(?i){wide}{i}")).is_none());
            assert!(Pattern::new(&format!("(?s-i:a)(?i:{wide}){i}")).is_none());
        }
        assert!(began.elapsed() < Duration::from_secs(5));
        // Without (?i) it is not.
        assert!(Pattern::new(&"[ -\u{10ffff}]".repeat(70)).is_some());
        assert!(Pattern::new(r"\pL{60}").is_none());
    }

    fn condition(field: &str, path: &str, pattern: &str) -> RuleCondition {
        RuleCondition {
            field: field.into(),
            op: "regex".into(),
            value: Some(pattern.into()),
            path: Some(path.into()),
            ..Default::default()
        }
    }

    #[test]
    fn what_is_wanted_is_searched_without_the_request() {
        let mut wanted = Wanted::default();
        let mut add = |field, path, pattern: &str, text| {
            let condition = condition(field, path, pattern);
            wanted.add(&condition, pattern.to_string(), text);
            condition
        };
        let long = "a".repeat(WANTED_BYTES - 10);
        let expected = [
            (add("body", "", "o+", None), true),
            (add("body", "", "^o", None), false),
            (add("body_path", "id", "^7$", Some("7")), true),
            (add("body_path", "id", "8", Some("7")), false),
            (add("body_path", "all", "a$", Some(&long)), true),
            (add("body_path", "all", "^aa", Some(&long)), true),
            // There is no room for this one.
            (add("body_path", "more", "a", Some(&long)), false),
        ];
        assert_eq!(wanted.texts.len(), 2);
        assert!(wanted.bytes() < WANTED_BYTES + 10 * 1024);
        let (found, cut) = wanted.search("foo");
        assert!(cut);
        assert_eq!(found, expected.clone().into_iter().collect());
        let known = Searches::brief(found);
        assert_eq!(known.known(&expected[0].0), Some(true));
        assert_eq!(known.known(&condition("body", "", "x")), None);
    }

    fn compiled_and_kept(pattern: &str) -> Compiled {
        kept(pattern).unwrap_or_else(|| keep(pattern, Pattern::new(pattern)))
    }

    #[test]
    fn what_is_compiled_is_kept_once_and_so_is_what_cannot_be() {
        let here = compiled_and_kept("shared[0-9]+").unwrap();
        let there = std::thread::spawn(|| compiled_and_kept("shared[0-9]+").unwrap());
        assert!(Arc::ptr_eq(&here, &there.join().unwrap()));
        assert!(compiled_and_kept("(").is_none());
        let kept = KEPT.lock().unwrap();
        let of = |pattern: &str| kept.as_ref().unwrap().patterns.get(pattern);
        assert!(of("(").is_some_and(Option::is_none));
    }

    #[test]
    fn what_is_kept_has_a_limit() {
        // The largest there are.
        let large = |i| format!(r"\pL\p{{Lu}}\pL\pL\pL\pL\p{{Lu}}{i}");
        let one = Pattern::new(&large(0)).unwrap().bytes;
        assert!(one > PATTERN_BYTES / 2, "{one}");
        // An endpoint's all fit, and those of many do not.
        let mut most = 0;
        for i in 0..300 {
            compiled_and_kept(&large(i));
            let kept = KEPT.lock().unwrap();
            let kept = kept.as_ref().unwrap();
            assert!(kept.bytes <= KEPT_BYTES);
            let these = kept.patterns.keys().filter(|p| p.starts_with(r"\pL\p{Lu}"));
            most = most.max(these.count());
        }
        assert!((MAX_PATTERNS..300).contains(&most), "{most}");
    }
}
