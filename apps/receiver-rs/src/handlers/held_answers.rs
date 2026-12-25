//! Room for the answers that are held after their capture is stored: those a
//! mock response's delay holds back, and large ones until they have been
//! written to the sender.
//!
//! Each kind has a room of its own, and an account may take twice what stays
//! free of one: alone two thirds of it, and with others there each still finds
//! some. Past that an answer is never refused, since its capture is stored: a
//! delayed one goes out at once, and a large one as its status alone.
//!
//! An answer keeps its place until its last byte is written, however long the
//! sender takes to read it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::{Body, HttpBody};
use axum::response::Response;

use crate::metrics;

/// Room for delayed answers.
const DELAYED_BYTES: usize = 64 * 1024 * 1024;
/// Room for large answers that are being written.
const LARGE_BYTES: usize = 32 * 1024 * 1024;
/// What a delayed answer counts for beyond its own bytes: about what its
/// connection takes.
const CONNECTION: usize = 24 * 1024;
/// An answer over this needs a place while it is written. The kernel takes a
/// smaller one off our hands at once.
const LARGE: usize = 16 * 1024;

pub struct HeldAnswers {
    delayed: Arc<Room>,
    large: Arc<Room>,
}

struct Room {
    size: usize,
    taken: Mutex<Taken>,
}

#[derive(Default)]
struct Taken {
    total: usize,
    by_account: HashMap<String, usize>,
}

/// An answer's place in a room, given back when it is dropped.
struct Place {
    room: Arc<Room>,
    account: String,
    bytes: usize,
}

/// What [`HeldAnswers::hold`] tells [`send`], in the response's extensions.
#[derive(Clone)]
struct Hold {
    delay: Duration,
    place: Arc<Place>,
}

impl Room {
    fn new(size: usize) -> Arc<Self> {
        Arc::new(Self {
            size,
            taken: Mutex::default(),
        })
    }

    fn taken(&self) -> MutexGuard<'_, Taken> {
        self.taken.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn place(self: &Arc<Self>, account: &str, bytes: usize) -> Option<Place> {
        let mut taken = self.taken();
        let free = self.size - taken.total;
        let own = taken.by_account.get(account).copied().unwrap_or(0);
        if bytes > free || own + bytes > 2 * free {
            return None;
        }
        taken.total += bytes;
        taken.by_account.insert(account.to_owned(), own + bytes);
        Some(Place {
            room: self.clone(),
            account: account.to_owned(),
            bytes,
        })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut taken = self.room.taken();
        taken.total -= self.bytes;
        if let Some(own) = taken.by_account.get_mut(&self.account) {
            *own -= self.bytes;
            if *own == 0 {
                taken.by_account.remove(&self.account);
            }
        }
    }
}

impl HeldAnswers {
    pub fn new() -> Self {
        Self {
            delayed: Room::new(DELAYED_BYTES),
            large: Room::new(LARGE_BYTES),
        }
    }

    /// `answer`, to be sent after `delay` for `account`, as there is room for
    /// it. It goes through [`send`].
    pub fn hold(&self, mut answer: Response, account: &str, mut delay: Duration) -> Response {
        let head: usize = (answer.headers().iter())
            .map(|(name, value)| name.as_str().len() + value.len())
            .sum();
        let bytes = head + answer.body().size_hint().lower() as usize;
        let mut place = None;
        if !delay.is_zero() {
            place = self.delayed.place(account, bytes + CONNECTION);
            if place.is_none() {
                metrics::answer("not_delayed");
                delay = Duration::ZERO;
            }
        }
        if place.is_none() && bytes > LARGE {
            place = self.large.place(account, bytes);
            if place.is_none() {
                metrics::answer("status_only");
                let status = answer.status();
                answer = Response::new(Body::empty());
                *answer.status_mut() = status;
            }
        }
        if let Some(place) = place {
            let place = Arc::new(place);
            answer.extensions_mut().insert(Hold { delay, place });
        }
        answer
    }
}

/// Waits out the delay of an answer that has one, and leaves its place with the
/// connection until it is written.
pub async fn send(mut answer: Response) -> Response {
    if let Some(Hold { delay, place }) = answer.extensions_mut().remove() {
        if !delay.is_zero() {
            crate::serve::for_the_sender(tokio::time::sleep(delay)).await;
        }
        crate::serve::until_written(place);
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: usize = 1024 * 1024;
    const LATER: Duration = Duration::from_secs(1);

    fn answer(size: usize) -> Response {
        axum::http::Response::builder()
            .status(201)
            .header("x-a", "b")
            .body(Body::from(vec![b'a'; size]))
            .unwrap()
    }

    fn delay_of(answer: &Response) -> Option<Duration> {
        answer.extensions().get::<Hold>().map(|hold| hold.delay)
    }

    fn size_of(answer: &Response) -> usize {
        answer.body().size_hint().exact().unwrap() as usize
    }

    #[test]
    fn an_answer_goes_out_as_it_is_and_gives_its_place_back() {
        let held = HeldAnswers::new();
        for (size, delay) in [
            (0, LATER),
            (5, LATER),
            (5, Duration::ZERO),
            (MIB, LATER),
            (MIB, Duration::ZERO),
        ] {
            let answer = held.hold(answer(size), "user:a", delay);
            assert_eq!(answer.status(), 201);
            assert_eq!(answer.headers()["x-a"], "b");
            assert_eq!(size_of(&answer), size);
            let expected = (!delay.is_zero() || size > LARGE).then_some(delay);
            assert_eq!(delay_of(&answer), expected, "{size} {delay:?}");
            let taken = held.delayed.taken().total + held.large.taken().total;
            assert_eq!(taken > 0, expected.is_some(), "{size} {delay:?}");
            drop(answer);
            for room in [&held.delayed, &held.large] {
                assert_eq!(room.taken().total, 0, "{size} {delay:?}");
                assert!(room.taken().by_account.is_empty());
            }
        }
        assert_eq!(metrics::counted_here(), "");
    }

    #[test]
    fn past_the_room_an_answer_is_not_delayed_and_then_its_status_alone() {
        let held = HeldAnswers::new();
        let mut kept = Vec::new();
        let (mut delayed, mut undelayed) = (0, 0);
        loop {
            let answer = held.hold(answer(MIB), "user:a", LATER);
            assert_eq!(answer.status(), 201);
            match delay_of(&answer) {
                Some(LATER) => delayed += 1,
                Some(_) => undelayed += 1,
                None => {
                    assert_eq!(size_of(&answer), 0);
                    assert!(answer.headers().is_empty());
                    break;
                }
            }
            assert_eq!(size_of(&answer), MIB);
            kept.push(answer);
        }
        // About two thirds of each room.
        assert_eq!((delayed, undelayed), (42, 21));
        assert_eq!(
            metrics::counted_here(),
            "answer.not_delayed=22 answer.status_only=1"
        );
        // A small one is always sent whole.
        let small = held.hold(answer(LARGE - 100), "user:a", Duration::ZERO);
        assert_eq!(size_of(&small), LARGE - 100);
        // Another account still finds room, and so does this one once its
        // answers are written.
        let other = held.hold(answer(MIB), "user:b", LATER);
        assert_eq!(delay_of(&other), Some(LATER));
        kept.clear();
        let again = held.hold(answer(MIB), "user:a", LATER);
        assert_eq!(delay_of(&again), Some(LATER));
    }

    #[test]
    fn how_many_small_answers_are_delayed_is_bounded_too() {
        let held = HeldAnswers::new();
        let kept: Vec<_> = std::iter::from_fn(|| {
            let answer = held.hold(answer(2), "user:a", LATER);
            delay_of(&answer).is_some().then_some(answer)
        })
        .collect();
        assert!((1_800..1_900).contains(&kept.len()), "{}", kept.len());
    }

    #[test]
    fn many_accounts_together_stay_within_the_room() {
        let room = Room::new(11);
        let places: Vec<_> = (0..20)
            .map(|account| room.place(&account.to_string(), 3))
            .collect();
        assert_eq!(places.iter().flatten().count(), 3);
        assert_eq!(room.taken().total, 9);
    }

    #[test]
    fn headers_count_like_the_body() {
        let held = HeldAnswers::new();
        let mut answer = answer(0);
        let long = axum::http::HeaderValue::from_str(&"h".repeat(LARGE)).unwrap();
        answer.headers_mut().insert("x-long", long);
        let _answer = held.hold(answer, "user:a", Duration::ZERO);
        assert!(held.large.taken().total > LARGE);
    }
}
