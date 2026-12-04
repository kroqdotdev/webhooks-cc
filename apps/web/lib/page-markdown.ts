import type { Element, ElementContent, Root, RootContent } from "hast";
import rehypeParse from "rehype-parse";
import rehypeRemark from "rehype-remark";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";
import { unified } from "unified";

/**
 * Markdown twins of the marketing pages that have no data of their own to
 * build one from (the comparisons, the provider pages, the free tools,
 * pricing, email testing): the page's rendered HTML, its <main> only,
 * converted to markdown. The docs, the home page and the share guides have
 * twins built from their sources instead (lib/markdown-negotiation.ts).
 */

/** Elements that carry nothing an agent reads: controls, scripts, pictures. */
const DROPPED = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "img",
  "picture",
  "video",
  "canvas",
  "iframe",
  "button",
  "form",
  "input",
  "textarea",
  "select",
  "nav",
]);

function keep(node: ElementContent | RootContent): boolean {
  if (node.type === "comment" || node.type === "doctype") return false;
  if (node.type !== "element") return true;
  if (DROPPED.has(node.tagName)) return false;
  // Decoration hidden from assistive technology is hidden from agents too.
  // A hidden="until-found" FAQ answer is not decoration, and stays.
  return String(node.properties?.ariaHidden) !== "true";
}

function hasText(node: Element): boolean {
  return node.children.some((child) =>
    child.type === "text" ? child.value.trim() !== "" : child.type === "element" && hasText(child)
  );
}

const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * A button that carries a question rather than an action: an accordion's
 * trigger, inside a heading, or expanding a panel it names (aria-expanded
 * with aria-controls). Its text is kept and only the button goes, so the
 * FAQ's questions stay in the markdown. A menu or dialog trigger, expanded
 * but outside a heading and naming no panel, is still dropped.
 */
function isDisclosure(node: Element, inHeading: boolean): boolean {
  if (node.tagName !== "button") return false;
  if (inHeading) return true;
  return node.properties?.ariaExpanded != null && node.properties?.ariaControls != null;
}

// A dropped control leaves a space, and so does a wrapper it emptied, so the
// words on either side of a row of buttons ("Start free:", then "or sign up")
// do not run together.
function prune(node: Element | Root, inHeading = false): void {
  const children: RootContent[] = node.children;
  node.children = children
    .filter((child) => child.type !== "comment" && child.type !== "doctype")
    .flatMap((child): RootContent[] => {
      if (child.type !== "element") return [child];
      if (isDisclosure(child, inHeading) && String(child.properties?.ariaHidden) !== "true") {
        prune(child, true);
        return child.children;
      }
      if (!keep(child)) return [{ type: "text", value: " " }];
      prune(child, inHeading || HEADINGS.has(child.tagName));
      const wrapper = child.tagName === "div" || child.tagName === "span";
      return wrapper && !hasText(child) ? [{ type: "text", value: " " }] : [child];
    }) as typeof node.children;
}

function findElement(node: Element | Root, tagName: string): Element | null {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.tagName === tagName) return child;
    const found = findElement(child, tagName);
    if (found) return found;
  }
  return null;
}

/** Links and anchors made absolute, so the markdown works away from the site. */
function absolutize(node: Element | Root, origin: string, path: string): void {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    const href = child.properties?.href;
    if (child.tagName === "a" && typeof href === "string") {
      if (href.startsWith("#")) child.properties.href = `${origin}${path}${href}`;
      else if (href.startsWith("/") && !href.startsWith("//")) {
        child.properties.href = `${origin}${href}`;
      }
    }
    absolutize(child, origin, path);
  }
}

function textOf(node: Element): string {
  let text = "";
  for (const child of node.children) {
    if (child.type === "text") text += child.value;
    else if (child.type === "element") text += textOf(child);
  }
  return text;
}

interface PageMeta {
  title: string | null;
  description: string | null;
  dateModified: string | null;
}

function readMeta(tree: Root): PageMeta {
  const head = findElement(tree, "head");
  const meta: PageMeta = { title: null, description: null, dateModified: null };
  if (!head) return meta;
  const walk = (node: Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "title" && meta.title === null) meta.title = textOf(child).trim();
      if (child.tagName === "meta" && child.properties?.name === "description") {
        const content = child.properties.content;
        if (typeof content === "string" && meta.description === null) meta.description = content;
      }
      walk(child);
    }
  };
  walk(head);
  return meta;
}

/** The newest dateModified in the page's JSON-LD, read before scripts are dropped. */
function readDateModified(tree: Root): string | null {
  let newest: string | null = null;
  const walk = (node: Element | Root) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "script" && child.properties?.type === "application/ld+json") {
        for (const match of textOf(child).matchAll(/"dateModified":"(\d{4}-\d{2}-\d{2})/g)) {
          if (!newest || match[1] > newest) newest = match[1];
        }
      }
      walk(child);
    }
  };
  walk(tree);
  return newest;
}

/** A YAML scalar that survives any title: quoted, with quotes and backslashes escaped. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * A page's HTML as markdown: front matter (title, description, canonical URL,
 * date) and the <main> element's content. `path` is the page's own path,
 * `origin` the site's.
 */
export function pageHtmlToMarkdown(html: string, origin: string, path: string): string {
  const tree = unified().use(rehypeParse).parse(html);
  const meta = readMeta(tree);
  meta.dateModified = readDateModified(tree);

  const main = findElement(tree, "main") ?? findElement(tree, "body");
  const body: Root = { type: "root", children: main ? main.children : [] };
  prune(body);
  absolutize(body, origin, path);

  const processor = unified()
    .use(rehypeRemark)
    .use(remarkGfm)
    .use(remarkStringify, { bullet: "-", emphasis: "_", fences: true, rule: "-" });
  const markdown = processor.stringify(processor.runSync(body));

  const front = ["---"];
  if (meta.title) front.push(`title: ${yamlString(meta.title)}`);
  if (meta.description) front.push(`description: ${yamlString(meta.description)}`);
  front.push(`canonical: ${origin}${path}`);
  if (meta.dateModified) front.push(`last_updated: ${meta.dateModified}`);
  front.push("---", "");

  return `${front.join("\n")}\n${markdown.trim()}\n`;
}
