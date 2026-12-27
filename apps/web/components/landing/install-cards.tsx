"use client";

import Link from "next/link";
import { TextLink } from "@/components/ui/text-link";
import { CopyButton } from "@/components/ui/copy-button";
import { Card } from "@/components/ui/card";
import { CodeBox } from "@/components/ui/code";

export function InstallCards() {
  return (
    <div className="mt-16 grid md:grid-cols-3 gap-6">
      <Card>
        <p className="text-xs font-bold text-muted-foreground mb-3">SDK</p>
        <CodeBox className="p-3! shadow-none! relative">
          <CopyButton text="npm install @webhooks-cc/sdk" />
          <code className="text-sm pr-8">
            <span className="text-primary">$</span> npm install @webhooks-cc/sdk
          </code>
        </CodeBox>
        <p className="text-xs text-muted-foreground mt-2">
          Also with{" "}
          <TextLink href="/installation">pnpm, yarn, and bun, or for Python and Go</TextLink>
        </p>
      </Card>
      <Card>
        <p className="text-xs font-bold text-muted-foreground mb-3">CLI</p>
        <CodeBox className="p-3! shadow-none! relative">
          <CopyButton text="curl -fsSL https://webhooks.cc/install.sh | sh" />
          <code className="text-sm pr-8">
            <span className="text-primary">$</span> curl -fsSL https://webhooks.cc/install.sh | sh
          </code>
        </CodeBox>
        <p className="text-xs text-muted-foreground mt-2">
          Also available via <TextLink href="/installation">Homebrew</TextLink>
        </p>
      </Card>
      <Card className="block group" render={<Link href="/docs/mcp" />}>
        <p className="text-xs font-bold text-muted-foreground mb-3">MCP</p>
        <p className="text-sm font-bold group-hover:text-primary transition-colors">
          Connect your AI agent: Claude Code, Cursor, VS Code, Codex, claude.ai & more.
        </p>
        <p className="text-xs text-primary font-bold mt-2 group-hover:underline">
          Setup guide &rarr;
        </p>
      </Card>
    </div>
  );
}
