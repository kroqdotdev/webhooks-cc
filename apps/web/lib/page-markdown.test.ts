import { describe, expect, it } from "vitest";
import { pageHtmlToMarkdown } from "./page-markdown";

const PAGE = `<!doctype html>
<html><head>
<title>Acme vs webhooks.cc | webhooks.cc</title>
<meta name="description" content="A made-up comparison &quot;for tests&quot;.">
</head><body>
<header><a href="/">Home</a></header>
<main>
<script type="application/ld+json">{"@type":"WebPage","dateModified":"2026-12-04"}</script>
<nav aria-label="Breadcrumb"><a href="/compare">Compare</a></nav>
<h1>Acme alternative</h1>
<p>Read the <a href="/docs/mcp">MCP docs</a> or <a href="#faq">the questions</a>.</p>
<svg aria-hidden="true"><path d="M0"></path></svg>
<span aria-hidden="true">decoration</span>
<table><thead><tr><th>Feature</th><th>Acme</th></tr></thead>
<tbody><tr><td>Email</td><td>No</td></tr></tbody></table>
<pre><code>npx whk tunnel 3000</code></pre>
<button type="button">Copy</button>
<button type="button" aria-expanded="false" aria-haspopup="menu">Open menu</button>
<button type="button" aria-expanded="true" aria-controls="panel-1">Show the details</button>
<div id="panel-1"><p>Details kept.</p></div>
<div><span>Start free:</span><div><button>GitHub</button></div><a href="/login">or sign up</a></div>
<form><input value="secret"></form>
<h2 id="faq">Questions</h2>
<h3><button type="button" aria-expanded="false"><span>Is this a question?</span><svg aria-hidden="true"><path d="M0"></path></svg></button></h3>
<div hidden="until-found"><p>An answer kept for search.</p></div>
</main>
<footer>Footer links</footer>
</body></html>`;

describe("pageHtmlToMarkdown", () => {
  const markdown = pageHtmlToMarkdown(PAGE, "https://webhooks.cc", "/compare/acme");

  it("starts with front matter from the head and the JSON-LD", () => {
    expect(markdown.startsWith("---\n")).toBe(true);
    expect(markdown).toContain('title: "Acme vs webhooks.cc | webhooks.cc"');
    expect(markdown).toContain('description: "A made-up comparison \\"for tests\\"."');
    expect(markdown).toContain("canonical: https://webhooks.cc/compare/acme");
    expect(markdown).toContain("last_updated: 2026-12-04");
  });

  it("keeps the main content as markdown, with absolute links", () => {
    expect(markdown).toContain("# Acme alternative");
    expect(markdown).toContain("[MCP docs](https://webhooks.cc/docs/mcp)");
    expect(markdown).toContain("[the questions](https://webhooks.cc/compare/acme#faq)");
    expect(markdown).toMatch(/\| Feature \| Acme \|/);
    expect(markdown).toContain("```\nnpx whk tunnel 3000\n```");
    expect(markdown).toContain("An answer kept for search.");
  });

  it("keeps an accordion's question, which sits in a button inside its heading", () => {
    expect(markdown).toContain("### Is this a question?");
    expect(markdown).not.toMatch(/^#+\s*$/m);
  });

  it("keeps a disclosure that names its panel, and drops a menu trigger", () => {
    expect(markdown).toContain("Show the details");
    expect(markdown).not.toContain("Open menu");
  });

  it("leaves out the chrome, the controls and the decoration", () => {
    for (const text of [
      "Footer links",
      "Breadcrumb",
      "Copy",
      "secret",
      "decoration",
      "dateModified",
    ]) {
      expect(markdown).not.toContain(text);
    }
    expect(markdown).not.toContain("[Home]");
    expect(markdown).not.toContain("[Compare]");
  });

  it("keeps a space where a control was dropped", () => {
    expect(markdown).toContain("Start free: [or sign up](https://webhooks.cc/login)");
  });
});
