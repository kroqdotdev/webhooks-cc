"use client";

import { Copy, Check } from "lucide-react";
import { useCopyWithFeedback } from "@/hooks/use-copy-with-feedback";

/** The copy mark, or a check while a copy is confirmed. */
export function CopyIcon({ copied, className }: { copied: boolean; className: string }) {
  return copied ? <Check className={className} /> : <Copy className={className} />;
}

interface CopyButtonProps {
  text: string;
  className?: string;
}

export function CopyButton({ text, className }: CopyButtonProps) {
  const { copy, isCopied } = useCopyWithFeedback();
  const copied = isCopied();

  const handleCopy = () => void copy(text);

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={
        className ??
        "absolute top-2 right-2 p-1.5 text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
      }
      aria-label="Copy to clipboard"
    >
      <CopyIcon copied={copied} className="h-4 w-4" />
    </button>
  );
}
