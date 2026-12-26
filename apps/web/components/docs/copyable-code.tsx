import { CopyButton } from "@/components/ui/copy-button";
import { CodeBox } from "@/components/ui/code";

/** A command or a snippet in a code box, with a button that copies it (or `copyText`). */
export function CopyableCode({ children, copyText }: { children: string; copyText?: string }) {
  return (
    <div className="relative">
      <CopyButton text={copyText ?? children} />
      <CodeBox
        className="text-sm overflow-x-auto whitespace-pre-wrap break-words pr-10"
        render={<pre />}
      >
        {children}
      </CodeBox>
    </div>
  );
}
