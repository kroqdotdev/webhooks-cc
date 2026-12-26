"use client";

import Link from "next/link";
import { Tabs, TabsList, TabsTab, TabsPanel } from "@/components/ui/tabs";
import { SiteHeader } from "@/components/nav/site-header";
import { DocsSidebar } from "@/components/docs/sidebar";
import { DocsBreadcrumbs } from "@/components/docs/breadcrumbs";
import { SearchModal } from "@/components/docs/search-modal";
import { CopyableCode } from "@/components/docs/copyable-code";
import { McpInstallGuide } from "@/components/docs/mdx/mcp-setup";

const TABS = ["cli", "sdk", "mcp"] as const;

const REMOTE_MCP_URL = "https://webhooks.cc/mcp";

export default function InstallationPage() {
  return (
    <div className="min-h-screen">
      <SiteHeader />

      <div className="px-4">
        <div className="max-w-7xl mx-auto flex">
          <DocsSidebar />
          <main className="flex-1 min-w-0 px-6 py-10 md:px-10">
            <DocsBreadcrumbs />
            <Tabs defaultValue="cli" render={<article className="max-w-3xl" />}>
              <h1 className="text-3xl md:text-4xl font-bold mb-4">Installation</h1>
              <p className="text-lg text-muted-foreground mb-8">
                Install the CLI, the SDKs for TypeScript, Python and Go, or the MCP server for your
                AI coding agent.
              </p>

              <TabsList className="border border-border rounded-md overflow-hidden flex mb-8">
                {TABS.map((t) => (
                  <TabsTab
                    key={t}
                    value={t}
                    className="flex-1 px-4 py-2.5 text-sm font-bold cursor-pointer transition-colors border-r border-border last:border-r-0 uppercase bg-background not-data-active:hover:bg-muted data-active:bg-selected data-active:text-selected-foreground"
                  >
                    {t}
                  </TabsTab>
                ))}
              </TabsList>

              {/* Every panel is rendered, so the page's HTML carries all three for
                  readers that do not run scripts; the inactive ones are hidden. */}
              <TabsPanel value="cli" keepMounted className="space-y-6">
                <section>
                  <h2 className="text-lg font-bold mb-3">Homebrew (macOS / Linux)</h2>
                  <CopyableCode>{`brew install kroqdotdev/tap/whk`}</CopyableCode>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">Shell script (macOS / Linux)</h2>
                  <CopyableCode>{`curl -fsSL https://webhooks.cc/install.sh | sh`}</CopyableCode>
                  <p className="text-sm text-muted-foreground mt-2">
                    Downloads the latest binary for your platform, verifies its checksum, and
                    installs it to <code className="font-mono font-bold">/usr/local/bin</code>, with
                    sudo when needed. Without root, for example in CI or an agent&apos;s sandbox,
                    pick a directory you can write to; it is created when missing:
                  </p>
                  <div className="mt-3">
                    <CopyableCode>{`curl -fsSL https://webhooks.cc/install.sh | WHK_INSTALL_DIR="$HOME/.local/bin" sh`}</CopyableCode>
                  </div>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">GitHub Releases</h2>
                  <p className="text-sm text-muted-foreground">
                    Download pre-built binaries for macOS, Linux, and Windows from{" "}
                    <a
                      href="https://github.com/kroqdotdev/webhooks-cc/releases"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary hover:underline font-bold"
                    >
                      GitHub Releases
                    </a>
                    .
                  </p>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">Verify</h2>
                  <CopyableCode>{`whk --version`}</CopyableCode>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">Updates</h2>
                  <p className="text-sm text-muted-foreground">
                    <code className="font-mono font-bold">whk</code> keeps itself up to date: it
                    checks once a day in the background and installs a signed release of the same
                    major version a day after it is published. A Homebrew install is left to{" "}
                    <code className="font-mono font-bold">brew upgrade whk</code>. Run{" "}
                    <code className="font-mono font-bold">whk update</code> to update now, or{" "}
                    <code className="font-mono font-bold">whk update --auto off</code> to turn it
                    off.
                  </p>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">Get started</h2>
                  <p className="text-sm text-muted-foreground mb-3">
                    Run <code className="font-mono font-bold">whk</code> on its own to list its
                    commands, or start with these:
                  </p>
                  <CopyableCode copyText="whk auth login">{`whk auth login      # authenticate via browser
whk tunnel 3000     # forward webhooks to localhost:3000`}</CopyableCode>
                  <p className="text-sm text-muted-foreground mt-2">
                    See the{" "}
                    <Link href="/docs/cli" className="text-primary hover:underline font-bold">
                      CLI docs
                    </Link>{" "}
                    for the full command reference.
                  </p>
                </section>
              </TabsPanel>

              <TabsPanel value="sdk" keepMounted className="space-y-6">
                <section>
                  <h2 className="text-lg font-bold mb-3">npm</h2>
                  <CopyableCode>{`npm install @webhooks-cc/sdk`}</CopyableCode>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">pnpm</h2>
                  <CopyableCode>{`pnpm add @webhooks-cc/sdk`}</CopyableCode>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">bun</h2>
                  <CopyableCode>{`bun add @webhooks-cc/sdk`}</CopyableCode>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">yarn</h2>
                  <CopyableCode>{`yarn add @webhooks-cc/sdk`}</CopyableCode>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">Quick start</h2>
                  <CopyableCode>
                    {`import { WebhooksCC } from "@webhooks-cc/sdk";

const client = new WebhooksCC({
  apiKey: process.env.WHK_API_KEY,
});

const endpoint = await client.endpoints.create({
  name: "my-endpoint",
});

console.log(endpoint.url);`}
                  </CopyableCode>
                </section>

                <p className="text-sm text-muted-foreground">
                  Generate an API key from your{" "}
                  <Link href="/account/api-keys" className="text-primary hover:underline font-bold">
                    API keys page
                  </Link>
                  . See the{" "}
                  <Link href="/docs/sdk" className="text-primary hover:underline font-bold">
                    SDK docs
                  </Link>{" "}
                  for the full API reference.
                </p>

                <section>
                  <h2 className="text-lg font-bold mb-3">Python</h2>
                  <CopyableCode>{`pip install webhooks-cc`}</CopyableCode>
                  <p className="text-sm text-muted-foreground mt-3">
                    The same testing tools for Python, with pytest fixtures. See the{" "}
                    <Link
                      href="/docs/sdk/python"
                      className="text-primary hover:underline font-bold"
                    >
                      Python SDK docs
                    </Link>
                    .
                  </p>
                </section>

                <section>
                  <h2 className="text-lg font-bold mb-3">Go</h2>
                  <CopyableCode>{`go get webhooks.cc/go`}</CopyableCode>
                  <p className="text-sm text-muted-foreground mt-3">
                    The same testing tools for Go, with helpers for <code>testing.TB</code>. See the{" "}
                    <Link href="/docs/sdk/go" className="text-primary hover:underline font-bold">
                      Go SDK docs
                    </Link>
                    .
                  </p>
                </section>
              </TabsPanel>

              <TabsPanel value="mcp" keepMounted className="space-y-10">
                <div className="space-y-6">
                  <div>
                    <h2 className="text-2xl font-bold mb-2">Remote server (recommended)</h2>
                    <p className="text-sm text-muted-foreground">
                      No key to paste and nothing to install. Add{" "}
                      <code className="font-mono font-bold">{REMOTE_MCP_URL}</code> to your client.
                      The first time it connects, webhooks.cc opens in your browser: sign in, or
                      sign up, and click Connect. There is no code to type.
                    </p>
                  </div>

                  <section>
                    <h3 className="text-lg font-bold mb-3">Claude Code</h3>
                    <CopyableCode>{`claude mcp add -s user --transport http webhooks-cc ${REMOTE_MCP_URL}`}</CopyableCode>
                    <p className="text-sm text-muted-foreground mt-2">
                      Then run <code className="font-mono font-bold">/mcp</code> in Claude Code and
                      pick webhooks-cc to sign in.
                    </p>
                  </section>

                  <section>
                    <h3 className="text-lg font-bold mb-3">OpenAI Codex</h3>
                    <CopyableCode>{`codex mcp add webhooks-cc --url ${REMOTE_MCP_URL}`}</CopyableCode>
                    <p className="text-sm text-muted-foreground mt-2">
                      Codex opens your browser to sign in. If it does not, run{" "}
                      <code className="font-mono font-bold">codex mcp login webhooks-cc</code>.
                    </p>
                  </section>

                  <section>
                    <h3 className="text-lg font-bold mb-3">Cursor</h3>
                    <p className="text-sm text-muted-foreground mb-3">
                      In <code className="font-mono font-bold">.cursor/mcp.json</code>:
                    </p>
                    <CopyableCode>{`{ "mcpServers": { "webhooks-cc": { "url": "${REMOTE_MCP_URL}" } } }`}</CopyableCode>
                  </section>

                  <section>
                    <h3 className="text-lg font-bold mb-3">VS Code</h3>
                    <p className="text-sm text-muted-foreground mb-3">
                      In <code className="font-mono font-bold">.vscode/mcp.json</code>:
                    </p>
                    <CopyableCode>{`{ "servers": { "webhooks-cc": { "type": "http", "url": "${REMOTE_MCP_URL}" } } }`}</CopyableCode>
                  </section>

                  <section>
                    <h3 className="text-lg font-bold mb-3">claude.ai and Claude Desktop</h3>
                    <p className="text-sm text-muted-foreground mb-3">
                      In Settings, Connectors, add a custom connector with this URL. ChatGPT takes
                      the same URL as a custom connector, in developer mode.
                    </p>
                    <CopyableCode>{REMOTE_MCP_URL}</CopyableCode>
                  </section>

                  <p className="text-sm text-muted-foreground">
                    Disconnect it at any time under{" "}
                    <Link href="/account/agents" className="text-primary hover:underline font-bold">
                      Connected agents
                    </Link>
                    . The{" "}
                    <Link
                      href="/docs/mcp#remote-server"
                      className="text-primary hover:underline font-bold"
                    >
                      remote server docs
                    </Link>{" "}
                    cover other clients and what differs from the local server.
                  </p>
                </div>

                <div className="space-y-6 border-t pt-10">
                  <div>
                    <h2 className="text-2xl font-bold mb-2">Local server</h2>
                    <p className="text-sm text-muted-foreground">
                      Runs <code className="font-mono font-bold">@webhooks-cc/mcp</code> on your
                      machine. Use it when your agent must send to localhost (
                      <code className="font-mono font-bold">send_to</code>,{" "}
                      <code className="font-mono font-bold">replay_request</code>) or share a local
                      site (<code className="font-mono font-bold">share_port</code>), to start in
                      the agent sandbox without an account, or in CI with an API key.
                    </p>
                  </div>

                  <McpInstallGuide compact />

                  <p className="text-sm text-muted-foreground">
                    See the{" "}
                    <Link href="/docs/mcp" className="text-primary hover:underline font-bold">
                      MCP docs
                    </Link>{" "}
                    for the full tool reference.
                  </p>
                </div>
              </TabsPanel>
            </Tabs>
          </main>
        </div>
      </div>

      <SearchModal />
    </div>
  );
}
