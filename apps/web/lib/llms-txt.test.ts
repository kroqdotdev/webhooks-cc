import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_CATALOG } from "@webhooks-cc/mcp/catalog";
import { getAllDocSlugs } from "@/lib/docs";
import { TEMPLATE_PROVIDER_COUNT, VERIFY_PROVIDER_COUNT } from "@/lib/provider-count";

// public/llms.txt and llms-full.txt are static files, so nothing else keeps
// them leading with the remote MCP server the way /auth.md does.
const read = (file: string) => fs.readFileSync(path.resolve(__dirname, "../public", file), "utf8");

const REMOTE = "claude mcp add -s user --transport http webhooks-cc https://webhooks.cc/mcp";
const LOCAL = "claude mcp add webhooks-cc -- npx -y @webhooks-cc/mcp";

describe("llms.txt", () => {
  it("starts agents on the remote MCP server, before the local server", () => {
    const llms = read("llms.txt");
    const start = llms.slice(llms.indexOf("## For AI agents: start here"));
    expect(start.indexOf(REMOTE)).toBeGreaterThan(-1);
    expect(start.indexOf(REMOTE)).toBeLessThan(start.indexOf(LOCAL));
  });
});

describe("the provider counts llms.txt states", () => {
  // A static file cannot read the SDK catalog, so this keeps its numbers equal
  // to it: a new provider fails here until the file says so.
  const llms = read("llms.txt");
  const counts = (pattern: RegExp) => [...llms.matchAll(pattern)].map((m) => Number(m[1]));

  it("names the SDK's template count", () => {
    const found = counts(/templates for (\d+) providers/g);
    expect(found.length).toBeGreaterThan(0);
    expect(new Set(found)).toEqual(new Set([TEMPLATE_PROVIDER_COUNT]));
  });

  it("names the SDK's verification count", () => {
    const found = [
      ...counts(/verified for (\d+) providers/g),
      ...counts(/verification of (\d+) of them/g),
    ];
    expect(found.length).toBeGreaterThan(0);
    expect(new Set(found)).toEqual(new Set([VERIFY_PROVIDER_COUNT]));
  });
});

describe("llms-full.txt", () => {
  it("lists the remote MCP server first in the MCP installation", () => {
    const full = read("llms-full.txt");
    const install = full.slice(full.indexOf("## MCP Server Reference"));
    expect(install.indexOf("**Remote server (recommended).**")).toBeGreaterThan(-1);
    expect(install.indexOf("**Remote server (recommended).**")).toBeLessThan(
      install.indexOf("**Local server.**")
    );
    expect(install.indexOf("claude mcp add -s user --transport http")).toBeLessThan(
      install.indexOf("claude mcp add webhooks-cc -- npx -y @webhooks-cc/mcp")
    );
  });
});

// Most readers of the docs are coding agents, and these two files are what
// many of them read first. They are written by hand, so the tests below hold
// them to the sources that change: the docs pages, the MCP tool catalog, the
// CLI's commands and capabilities.json. A new page, tool, command or route
// fails here until the files say so, and so does a claim that something
// needs the dashboard when an API key or agent can do it.

const REPO = path.resolve(__dirname, "../../..");

describe("llms.txt links every docs page", () => {
  it("lists each page under All documentation pages", async () => {
    const llms = read("llms.txt");
    const start = llms.indexOf("## All documentation pages");
    const end = llms.indexOf("\n## ", start + 1);
    // Each entry ends its line with the page's URL.
    const lines = llms.slice(start, end).split("\n");
    const urls = (await getAllDocSlugs()).map((slug) =>
      slug ? `https://webhooks.cc/docs/${slug}` : "https://webhooks.cc/docs"
    );
    expect(urls.filter((url) => !lines.some((line) => line.endsWith(`: ${url}`)))).toEqual([]);
    // And names no page that is gone.
    const listed = lines.flatMap(
      (line) => /: (https:\/\/webhooks\.cc\/docs\S*)$/.exec(line)?.[1] ?? []
    );
    expect(listed.filter((url) => !urls.includes(url))).toEqual([]);
  });
});

describe("the MCP tools llms-full.txt lists", () => {
  const full = read("llms-full.txt");
  const section = full.slice(
    full.indexOf("### MCP Tools"),
    full.indexOf("### Supported Providers for Signed Webhooks")
  );
  const listed = [...section.matchAll(/^- `(\w+)`:/gm)].map((m) => m[1]);

  it("are exactly the tools in the catalog", () => {
    expect([...listed].sort()).toEqual(Object.keys(TOOL_CATALOG).sort());
  });

  it("sit under the group each tool belongs to", () => {
    const misplaced: string[] = [];
    for (const block of section.split(/^\*\*(?=\w+\*\*$)/m).slice(1)) {
      const group = block.slice(0, block.indexOf("**"));
      for (const [, tool] of block.matchAll(/^- `(\w+)`:/gm)) {
        if (TOOL_CATALOG[tool]?.group !== group) misplaced.push(`${tool} under ${group}`);
      }
    }
    expect(misplaced).toEqual([]);
  });

  it("states the catalog's count", () => {
    const count = Object.keys(TOOL_CATALOG).length;
    expect(full).toContain(`The local server has ${count} tools`);
  });
});

/** The CLI's top-level commands, from its clap definition, hidden ones left out. */
function cliCommands(): string[] {
  const source = fs.readFileSync(path.join(REPO, "apps/cli-rs/src/cli/mod.rs"), "utf8");
  const body = source.slice(source.indexOf("pub enum Command {"));
  const enumBody = body.slice(0, body.indexOf("\n}\n"));
  const commands: string[] = [];
  let attributes = "";
  for (const line of enumBody.split("\n").slice(1)) {
    if (/^ {4}#\[/.test(line)) attributes += line;
    const variant = /^ {4}([A-Z]\w*)\b/.exec(line);
    if (!variant) continue;
    const named = /name = "([\w-]+)"/.exec(attributes)?.[1];
    if (!/hide = true/.test(attributes)) {
      commands.push(named ?? variant[1].replace(/(?<=[a-z])(?=[A-Z])/g, "-").toLowerCase());
    }
    attributes = "";
  }
  return commands;
}

describe("the CLI commands both files name", () => {
  const commands = cliCommands();

  it("found the CLI's commands", () => {
    expect(commands).toEqual(expect.arrayContaining(["tunnel", "wait", "api", "update-endpoint"]));
    expect(commands).not.toContain("update-background");
  });

  it.each(["llms.txt", "llms-full.txt"])("%s names only commands whk has", (file) => {
    // Commands, not prose ("whk acts as"): at the start of a line or a code span.
    const named = [...read(file).matchAll(/(?:^|`)whk ([a-z][a-z-]*)/gm)].map((m) => m[1]);
    expect(named.filter((name) => !commands.includes(name))).toEqual([]);
  });

  it("llms-full.txt lists every command", () => {
    const reference = read("llms-full.txt");
    const cli = reference.slice(
      reference.indexOf("## CLI Reference"),
      reference.indexOf("## REST API Reference")
    );
    expect(commands.filter((name) => !new RegExp(`\\bwhk ${name}(?![\\w-])`).test(cli))).toEqual(
      []
    );
  });

  it("no longer offer the retired full-screen interface", () => {
    for (const file of ["llms.txt", "llms-full.txt"]) {
      expect(read(file)).not.toMatch(/\bTUI\b|Ratatui|--nogui/);
    }
  });
});

interface Capability {
  id: string;
  routes: string[];
  approval?: string;
  sessionOnly?: string;
}

/** `/api/teams/[teamId]` and `/api/teams/[id]` name the same route. */
const normalise = (route: string) => route.replace(/\[[^\]]+\]/g, "[]").replace(/\?.*$/, "");

describe("the REST routes llms-full.txt lists", () => {
  const capabilities = (
    JSON.parse(fs.readFileSync(path.join(REPO, "capabilities.json"), "utf8")) as {
      capabilities: Capability[];
    }
  ).capabilities;
  const kind = new Map<string, Capability>();
  for (const capability of capabilities) {
    for (const route of capability.routes) {
      const [method, routePath] = route.split(" ");
      kind.set(`${method} ${normalise(routePath)}`, capability);
    }
  }

  const full = read("llms-full.txt");
  const rest = full.slice(
    full.indexOf("## REST API Reference"),
    full.indexOf("## Conditional Response Rules")
  );
  const rows = rest
    .split("\n")
    .filter((line) => /^\| [A-Z*]/.test(line) && !line.startsWith("| Method"))
    .map((line) => {
      const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
      return {
        line,
        methods: cells[1].split("/"),
        paths: [...cells[2].matchAll(/`([^`]+)`/g)].map((m) => normalise(m[1])),
        auth: cells[3],
      };
    });
  const pairs = (row: (typeof rows)[number]) =>
    row.methods.flatMap((method) => row.paths.map((routePath) => `${method} ${routePath}`));
  /** Whether a row lists this route: its method (a `*` row, every method) and path. */
  const lists = (row: (typeof rows)[number], route: string) => {
    const [method, routePath] = route.split(" ");
    return (
      row.paths.includes(routePath) && (row.methods.includes("*") || row.methods.includes(method))
    );
  };
  const routesWhere = (test: (capability: Capability) => boolean) =>
    [...kind.entries()].filter(([, capability]) => test(capability)).map(([route]) => route);

  it("name only routes the app has, with methods their route.ts exports", () => {
    const missing = rows.flatMap(pairs).filter((route) => {
      const [method, routePath] = route.split(" ");
      // Walk app/ segment by segment; `[]` is whichever dynamic segment is there.
      let dir = path.join(REPO, "apps/web/app");
      for (const segment of routePath.split("/").filter(Boolean)) {
        const next =
          segment === "[]"
            ? fs.readdirSync(dir).find((entry) => /^\[[^.\]]+\]$/.test(entry))
            : segment;
        if (!next || !fs.existsSync(path.join(dir, next))) return true;
        dir = path.join(dir, next);
      }
      const file = path.join(dir, "route.ts");
      if (!fs.existsSync(file)) return true;
      if (method === "*") return false;
      const source = fs.readFileSync(file, "utf8");
      return !new RegExp(`^export (?:async function|function|const) ${method}\\b`, "m").test(
        source
      );
    });
    expect(missing).toEqual([]);
  });

  it("cover every route in capabilities.json, method and path", () => {
    const missing = [...kind.keys()].filter((route) => !rows.some((row) => lists(row, route)));
    expect(missing).toEqual([]);
  });

  it("call a route Session exactly when capabilities.json says a person must be in the loop", () => {
    const session = rows.filter((row) => /\bSession\b/.test(row.auth));
    const wrong = session
      .flatMap(pairs)
      .filter((route) => kind.has(route) && !kind.get(route)?.sessionOnly);
    expect(wrong).toEqual([]);
    const unmarked = routesWhere((capability) => Boolean(capability.sessionOnly)).filter(
      (route) => !session.some((row) => lists(row, route))
    );
    expect(unmarked).toEqual([]);
  });

  it("mark a route as an approval exactly when it asks the owner", () => {
    const approval = rows.filter((row) => /\bapproval\b/.test(row.auth));
    const unmarked = routesWhere((capability) => Boolean(capability.approval)).filter(
      (route) => !approval.some((row) => lists(row, route))
    );
    expect(unmarked).toEqual([]);
    const wrong = approval
      .flatMap(pairs)
      .filter((route) => kind.has(route) && !kind.get(route)?.approval);
    expect(wrong).toEqual([]);
  });
});
