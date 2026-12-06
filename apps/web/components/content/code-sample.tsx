import { CopyButton } from "@/components/ui/copy-button";
import { CodeBox } from "@/components/ui/code";
import { highlightCode } from "@/lib/highlight";

/** Escapes text for the code element when there is no grammar for it (shell). */
function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * A static code sample on a marketing or comparison page: highlighted on the
 * server, with a copy button. `shell` samples are shown as plain text.
 */
export function CodeSample({
  code,
  language,
  label,
  className,
}: {
  code: string;
  language: "typescript" | "python" | "json" | "shell";
  /** A caption above the code, such as the tool or file it belongs to. */
  label?: string;
  className?: string;
}) {
  const html = language === "shell" ? escapeHtml(code) : highlightCode(code, language);
  return (
    <figure className={className}>
      {label && (
        <figcaption className="text-xs font-bold text-muted-foreground mb-2">{label}</figcaption>
      )}
      <div className="relative">
        <CopyButton text={code} />
        <CodeBox className="syntax-highlight overflow-x-auto text-sm pr-10" render={<pre />}>
          {/* Safe: highlightCode returns Prism-encoded tokens, and shell samples are escaped. */}
          <code dangerouslySetInnerHTML={{ __html: html }} />
        </CodeBox>
      </div>
    </figure>
  );
}
