"use client";

import { useState, useMemo } from "react";
import Link from "next/link";
import { CopyableCode } from "@/components/docs/copyable-code";
import { AgentSkillInstall } from "@/components/docs/agent-skill-install";
import { cn } from "@/lib/utils";

const KEY_PLACEHOLDER = "whcc_...";
const KEY_REGEX = /^whcc_[A-Za-z0-9_-]+$/;

const VSCODE_URL =
  "https://insiders.vscode.dev/redirect/mcp/install?name=webhooks-cc&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40webhooks-cc%2Fmcp%22%5D%2C%22env%22%3A%7B%22WHK_API_KEY%22%3A%22%24%7Binput%3Awhk_api_key%7D%22%7D%7D&inputs=%5B%7B%22id%22%3A%22whk_api_key%22%2C%22type%22%3A%22promptString%22%2C%22description%22%3A%22webhooks.cc%20API%20key%20%28get%20yours%20at%20webhooks.cc%2Faccount%29%22%2C%22password%22%3Atrue%7D%5D";

function buildCursorUrl(apiKey: string) {
  const config = JSON.stringify({
    command: "npx",
    args: ["-y", "@webhooks-cc/mcp"],
    env: { WHK_API_KEY: apiKey },
  });
  // Use TextEncoder for Unicode safety (btoa only handles Latin-1)
  const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(config)));
  return `https://cursor.com/en/install-mcp?name=webhooks-cc&config=${encoded}`;
}

const BTN =
  "inline-flex items-center gap-2 px-4 py-2 rounded-md border border-border bg-background font-bold text-sm shadow-surface hover:shadow-none transition-all hover:bg-muted";

/** The local server's setup; the remote server's comes first in the page around it. `compact` is the installation page's size. */
export function McpInstallGuide({ compact = false }: { compact?: boolean }) {
  const heading = cn("font-bold mb-3", compact ? "text-lg" : "text-xl");
  const [apiKey, setApiKey] = useState("");
  const trimmed = apiKey.trim();
  const key = trimmed && KEY_REGEX.test(trimmed) ? trimmed : KEY_PLACEHOLDER;
  const cursorUrl = useMemo(() => buildCursorUrl(key), [key]);

  return (
    <div className={compact ? "space-y-6" : "space-y-8"}>
      <section>
        <h3 className={heading}>Your API key</h3>
        <p className={cn("text-muted-foreground mb-3", compact && "text-sm")}>
          Paste your API key to fill it into every command below. It stays in your browser only.
          Nothing is sent or stored.
        </p>
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="whcc_..."
          className="w-full px-3 py-2 rounded-md border border-border bg-background text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary"
          autoComplete="off"
          spellCheck={false}
          aria-label="webhooks.cc API key"
        />
        <p className="text-sm text-muted-foreground mt-2">
          Get your key from your{" "}
          <Link href="/account/api-keys" className="text-primary hover:underline font-bold">
            API keys page
          </Link>
          .
        </p>
      </section>

      <AgentSkillInstall headingClassName={compact ? "text-lg" : "text-xl"} />

      <section>
        <h3 className={heading}>One-click install</h3>
        <div className="space-y-3">
          <div>
            <a href={cursorUrl} target="_blank" rel="noopener noreferrer" className={BTN}>
              Add to Cursor
            </a>
            <p className="text-sm text-muted-foreground mt-1.5">
              {key !== KEY_PLACEHOLDER
                ? "Your key is included in the link, so do not share this URL."
                : "Paste your key above first. It gets baked into the install link."}
            </p>
          </div>
          <div>
            <a href={VSCODE_URL} target="_blank" rel="noopener noreferrer" className={BTN}>
              Add to VS Code
            </a>
            <p className="text-sm text-muted-foreground mt-1.5">
              VS Code prompts you for your key during install.
            </p>
          </div>
        </div>
      </section>

      <section>
        <h3 className={heading}>Claude Code</h3>
        <CopyableCode>{`claude mcp add -s user webhooks-cc -e WHK_API_KEY=${key} -- npx -y @webhooks-cc/mcp`}</CopyableCode>
      </section>

      <section>
        <h3 className={heading}>Cursor (CLI)</h3>
        <CopyableCode>{`npx @webhooks-cc/mcp setup cursor --api-key ${key}`}</CopyableCode>
      </section>

      <section>
        <h3 className={heading}>VS Code (CLI)</h3>
        <CopyableCode>{`npx @webhooks-cc/mcp setup vscode --api-key ${key}`}</CopyableCode>
      </section>

      <section>
        <h3 className={heading}>OpenAI Codex</h3>
        <CopyableCode>{`codex mcp add webhooks-cc -e WHK_API_KEY=${key} -- npx -y @webhooks-cc/mcp`}</CopyableCode>
      </section>

      <section>
        <h3 className={heading}>Devin Desktop (formerly Windsurf)</h3>
        <CopyableCode>{`npx @webhooks-cc/mcp setup devin --api-key ${key}`}</CopyableCode>
      </section>

      <section>
        <h3 className={heading}>Claude Desktop</h3>
        <CopyableCode>{`npx @webhooks-cc/mcp setup claude-desktop --api-key ${key}`}</CopyableCode>
      </section>

      <section>
        <h3 className={heading}>Manual config</h3>
        <p className={cn("text-muted-foreground mb-3", compact && "text-sm")}>
          For any tool that reads an MCP config JSON file:
        </p>
        <CopyableCode>
          {`{
  "mcpServers": {
    "webhooks-cc": {
      "command": "npx",
      "args": ["-y", "@webhooks-cc/mcp"],
      "env": {
        "WHK_API_KEY": "${key}"
      }
    }
  }
}`}
        </CopyableCode>
      </section>
    </div>
  );
}
