"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { CircleAlert, CircleCheck, CircleHelp, TriangleAlert } from "lucide-react";
import { CopyButton } from "@/components/ui/copy-button";
import { Skeleton } from "@/components/ui/skeleton";
import { Label } from "@/components/ui/label";
import { TabsList, TabsTab } from "@/components/ui/tabs";
import type { AnswerExplanation } from "@/lib/tools/answer";
import { cn } from "@/lib/utils";
import { CodeBox } from "@/components/ui/code";
import { Button } from "@/components/ui/button";
import {
  trackToolNextStep,
  trackToolNextStepShown,
  trackToolNextStepViewed,
} from "@/lib/analytics";
import { firstInPageView, observeFirstView } from "@/lib/tools/first-view";
import { signUpHref, toolSignupSource } from "@/lib/signup-source";

/**
 * The parts the free tools share (lib/tools). What a person types into a tool
 * is theirs: every control and every place that shows it back carries
 * `ph-no-capture`, and no control has a `name`, so even a native form submit
 * (Enter before the page has hydrated) would put nothing in the URL.
 */

/**
 * The class for a control that holds a credential or the person's own content,
 * and for the block that shows a result: a provider's answer names the
 * person's channel and webhook, so analytics and recordings skip that too.
 */
export const PRIVATE_INPUT = "ph-no-capture";

/** Attributes that keep a browser from remembering or rewriting a credential. */
export const NO_MEMORY = {
  autoComplete: "off",
  autoCorrect: "off",
  autoCapitalize: "off",
  spellCheck: false,
  "data-1p-ignore": true,
  "data-lpignore": "true",
} as const;

interface FieldProps {
  id: string;
  label: string;
  /** Shown under the control while there is no error. */
  hint?: ReactNode;
  error?: string | null;
  /** To the right of the label: a character count, an "optional". */
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** A labelled control with its hint or its error beneath. Give the control `id` and `aria-describedby={fieldNote(id)}`. */
export function Field({ id, label, hint, error, aside, children, className }: FieldProps) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <Label htmlFor={id}>{label}</Label>
        {aside ? <span className="text-xs text-muted-foreground">{aside}</span> : null}
      </div>
      {children}
      {error ? (
        <p
          id={fieldNote(id)}
          role="alert"
          className={cn(PRIVATE_INPUT, "text-sm text-destructive-ink")}
        >
          {error}
        </p>
      ) : hint ? (
        <p id={fieldNote(id)} className={cn(PRIVATE_INPUT, "text-sm text-muted-foreground")}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function fieldNote(id: string): string {
  return `${id}-note`;
}

/** "1,204 / 2,000", in the error colour once over. */
export function Count({ value, max }: { value: number; max: number }) {
  return (
    <span className={cn("font-mono tabular-nums", value > max && "text-destructive-ink")}>
      {value.toLocaleString("en-US")} / {max.toLocaleString("en-US")}
    </span>
  );
}

const TONE: Record<AnswerExplanation["outcome"], string> = {
  ok: "border-primary/40 bg-selected text-selected-foreground",
  failed: "border-destructive/50 bg-destructive/5",
  unreadable: "border-input bg-muted",
};

const ICON = {
  ok: CircleCheck,
  failed: CircleAlert,
  unreadable: CircleHelp,
} as const;

/** What happened, in words: the tool's verdict on a provider's answer or a signature. */
export function Verdict({ explanation }: { explanation: AnswerExplanation }) {
  const Icon = ICON[explanation.outcome];
  return (
    <div
      role="status"
      aria-live="polite"
      data-outcome={explanation.outcome}
      className={cn("flex gap-3 rounded-lg border p-4", TONE[explanation.outcome])}
    >
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 h-5 w-5 shrink-0",
          explanation.outcome === "failed" && "text-destructive-ink"
        )}
      />
      <div className="min-w-0 space-y-1">
        <p className="font-bold">{explanation.title}</p>
        <p className="text-sm leading-relaxed">{explanation.detail}</p>
        {explanation.warning && (
          <p className="flex gap-1.5 text-sm leading-relaxed font-medium">
            <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{explanation.warning}</span>
          </p>
        )}
      </div>
    </div>
  );
}

/** The least height held for an answer, in pixels, for a panel that opens low on the screen. */
const RESERVED_HEIGHT = 480;

/**
 * Where a tool shows its result. It opens the moment a request is sent and
 * holds its place until the answer comes: down to the bottom of the screen,
 * or the height it had or RESERVED_HEIGHT if that is more. An answer that opened or refilled the panel
 * by itself, a second after the press, moved everything below it under the
 * person's finger (on phones a layout shift above 0.5 for every send). An
 * answer shorter than the room held for it, such as a refusal after a full
 * result, keeps that room down to the bottom of the screen, so nothing in
 * view moves up either; the rest closes out of sight. Heights are set before
 * the browser paints, so nothing moves in between.
 *
 * `note` is what comes and goes with an answer beside it (a provider's "slow
 * down"): inside the panel it takes the placeholder's room, above it would
 * push the panel down. The pressed button already says that the request is on
 * its way, so the placeholder is hidden from screen readers.
 */
export function ResultArea({
  waiting,
  note,
  children,
}: {
  waiting: boolean;
  note?: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const height = useRef(0);

  // After every render, so typing in the form also closes room that is no longer in view.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const inView = window.innerHeight - element.getBoundingClientRect().top;
    const held = waiting
      ? Math.max(height.current, RESERVED_HEIGHT, inView)
      : Math.max(0, Math.min(height.current, inView));
    element.style.minHeight = `${held}px`;
    height.current = element.offsetHeight;
  });

  if (!waiting && !children) return note || null;
  return (
    <div
      ref={ref}
      data-testid="tool-result"
      className={cn(PRIVATE_INPUT, "space-y-4 border-t border-border pt-5")}
    >
      {note}
      {waiting ? (
        <div aria-hidden className="space-y-4">
          <Skeleton className="h-24 rounded-lg motion-reduce:animate-none" />
          <Skeleton className="h-64 rounded-lg motion-reduce:animate-none" />
        </div>
      ) : (
        children
      )}
    </div>
  );
}

interface CodeSampleProps {
  label: string;
  code: string;
  /** Beside the label: an HTTP status. */
  aside?: ReactNode;
  testId?: string;
}

/** Text to read or copy: a provider's raw answer, a curl command, a signature. Never captured. */
export function CodeSample({ label, code, aside, testId }: CodeSampleProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-sm font-medium">{label}</p>
        {aside ? <span className="font-mono text-xs text-muted-foreground">{aside}</span> : null}
      </div>
      <div className={cn("relative", PRIVATE_INPUT)}>
        <CopyButton text={code} />
        <CodeBox
          render={<pre data-testid={testId} />}
          className="max-h-80 overflow-auto whitespace-pre-wrap break-all pr-10"
        >
          {code}
        </CodeBox>
      </div>
    </div>
  );
}

interface ModeTabsProps<Mode extends string> {
  label: string;
  modes: readonly { value: Mode; label: string }[];
}

/** The tab bar that switches a tool between two ways of working; wrap it in `Tabs`. */
export function ModeTabs<Mode extends string>({ label, modes }: ModeTabsProps<Mode>) {
  return (
    <TabsList aria-label={label} className="flex gap-5 border-b border-border text-sm">
      {modes.map((mode) => (
        <TabsTab
          key={mode.value}
          value={mode.value}
          className="cursor-pointer whitespace-nowrap pb-2 text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring not-data-active:hover:text-foreground data-active:font-medium data-active:text-foreground data-active:shadow-[inset_0_-2px_0_hsl(var(--primary))]"
        >
          {mode.label}
        </TabsTab>
      ))}
    </TabsList>
  );
}

interface ResultNextStepProps {
  /** The tool's slug, for analytics and the sign-up's source. */
  tool: string;
  title: string;
  children: ReactNode;
  /** The docs page that explains the feature. */
  docs: { href: string; label: string };
  /**
   * The step's own button in place of "Sign up free", for a step that does
   * something with what was just tested (the chat testers' connect button).
   * It handles signing up itself.
   */
  action?: { label: string; onClick: () => void; busy?: boolean };
  /** Under the buttons, in small print: what taking the step asks of the person. */
  footnote?: ReactNode;
}

/**
 * Shown under a successful answer (a message sent, or a URL found to work):
 * the one thing webhooks.cc does with the webhook URL the person just tested.
 * Someone with a working webhook URL is most likely wiring up alerts, and the
 * next step meets them there instead of at the bottom of the page. It goes
 * right under the verdict, so it is in view without scrolling past the
 * provider's answer. The links are plain anchors: a sender page's policy
 * allows its provider's origin, so leaving it loads a fresh document anyway
 * (lib/tools/own-document.ts), and a client-side navigation would only add a
 * fetch before that reload. Its sign-up link names the tool as the account's
 * source (lib/signup-source.ts). Rendering it is `tool_next_step_shown`; it
 * filling half of itself or of the screen, once per tool and page load, is
 * `tool_next_step_viewed` (lib/tools/first-view.ts), which is what clicks are
 * read against.
 */
export function ResultNextStep({
  tool,
  title,
  children,
  docs,
  action,
  footnote,
}: ResultNextStepProps) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    trackToolNextStepShown(tool);
  }, [tool]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeFirstView(element, () => {
      if (firstInPageView(tool)) trackToolNextStepViewed(tool);
    });
  }, [tool]);

  return (
    <section
      ref={ref}
      aria-label="Next step"
      data-testid="tool-next-step"
      className="rounded-lg border p-4 sm:p-5"
    >
      <h2 className="font-bold">{title}</h2>
      <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">{children}</p>
      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3">
        {action ? (
          <Button
            type="button"
            disabled={action.busy}
            onClick={() => {
              trackToolNextStep(tool, "connect");
              action.onClick();
            }}
          >
            {action.label}
          </Button>
        ) : (
          <Button
            render={<a href={signUpHref(toolSignupSource(tool))} />}
            onClick={() => trackToolNextStep(tool, "sign_up")}
          >
            Sign up free
          </Button>
        )}
        <a
          href={docs.href}
          className="text-sm font-bold text-primary hover:underline"
          onClick={() => trackToolNextStep(tool, "docs")}
        >
          {docs.label}
        </a>
      </div>
      {footnote ? <p className="mt-3 text-xs text-muted-foreground">{footnote}</p> : null}
    </section>
  );
}

/** A checkbox with a note under its label. Nameless, like every control here. */
export function Checkbox({
  checked,
  onChange,
  label,
  note,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  note: string;
}) {
  return (
    <label className="flex items-start gap-2.5 text-sm">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span>
        {label}
        <span className="block text-muted-foreground">{note}</span>
      </span>
    </label>
  );
}

/** What keeps a form from being sent, announced as it appears. */
export function Problems({ problems }: { problems: readonly string[] }) {
  if (problems.length === 0) return null;
  return (
    <ul role="alert" className={`${PRIVATE_INPUT} space-y-1 text-sm text-destructive-ink`}>
      {problems.map((problem) => (
        <li key={problem}>{problem}</li>
      ))}
    </ul>
  );
}
