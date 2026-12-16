import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { INDEXABLE_PAGE_PATHS, PUBLIC_PAGE_FILES } from "../gateway/src/site-routes";

const web = new URL("../web/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file.replace(/^\//, ""), web), "utf8");

test("public pages have distinct canonical metadata and local design-system assets", () => {
  const titles = new Set<string>();
  for (const path of INDEXABLE_PAGE_PATHS) {
    const html = read(PUBLIC_PAGE_FILES[path]);
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
    expect(title).toBeTruthy();
    expect(titles.has(title!)).toBe(false); titles.add(title!);
    expect((html.match(/<h1(?:\s|>)/g) ?? []).length).toBe(1);
    expect(html).toContain(`rel="canonical" href="https://engram.ani.computer${path}"`);
    expect(html).toContain('data-design-system="signal"');
    expect(html).toContain('href="/design-system.css"');
    expect(html).toContain('name="description"');
    expect(html).toContain('property="og:image"');
    expect(html).toContain('/brand/engram-social.png');
    expect(html).not.toMatch(/<meta name="robots" content="noindex/);
  }
});

test("sitemap contains only canonical public pages while private app stays noindex", () => {
  const locations = [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
  expect(locations).toEqual(INDEXABLE_PAGE_PATHS.map(path => `https://engram.ani.computer${path}`));
  expect(read("robots.txt")).toContain("Sitemap: https://engram.ani.computer/sitemap.xml");
  expect(read("index.html")).toContain('name="robots" content="noindex, noarchive"');
  expect(read("design-system.html")).toContain('name="robots" content="noindex');
});

test("every public invitation request names the supplied X destination", () => {
  for (const path of INDEXABLE_PAGE_PATHS) {
    const anchors = [...read(PUBLIC_PAGE_FILES[path]).matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
    for (const [, href, label] of anchors) {
      if (/ask[^<]*for an invite|ask for an invite on X/i.test(label)) expect(href).toBe("https://x.com/anirudh_twt");
    }
  }
});

// Public pages use the marketing kit (docs/DESIGN-SYSTEM.md "Marketing kit"); the
// retired app-era primitives and decorations stay out of them.
test("public pages avoid retired primitives, italics, serif type and section numbering", () => {
  const pages = [...new Set([...INDEXABLE_PAGE_PATHS.map(path => PUBLIC_PAGE_FILES[path]), "not-found.html", "changelog.html"])];
  for (const file of pages) {
    const html = read(file);
    expect(html).not.toMatch(/class="[^"]*\b(?:ds-badge|ds-sticker|ds-eyebrow|ds-editorial|m-editorial|ds-divider|ds-card|ds-panel|ds-context-flow|ds-logo-ticker|ds-product-logo-frame)(?![\w-])/);
    expect(html).not.toMatch(/<hr\b|<(?:em|i)>|data-marketing-stream|data-context-flow|data-logo-ticker|marketing\.js/);
    expect(html).not.toMatch(/>\s*0\d\s*(?:\/|—)/);
    expect(html).not.toMatch(/serif/i);
  }
});

test("shared and public stylesheets never tighten letter-spacing, italicize or load a serif", () => {
  for (const file of ["design-system.css", "marketing.css"]) {
    const css = read(file);
    expect(css).not.toMatch(/letter-spacing:\s*-/);
    expect(css).not.toMatch(/font-style:\s*italic/);
    expect(css).not.toMatch(/Instrument|font-family:[^;]*\bserif\b(?![-])/i);
  }
});

test("every public page loads the shared interactions and works without them", () => {
  const pages = [...new Set([...INDEXABLE_PAGE_PATHS.map(path => PUBLIC_PAGE_FILES[path]), "not-found.html"])];
  for (const file of pages) {
    const html = read(file);
    expect(html).toContain('<script type="module" src="/marketing-site.js"></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/); // CSP: no inline scripts
    expect(html).toContain('data-nav-toggle');
    expect(html).not.toMatch(/\sstyle="/); // icons and delays use data attributes, so a strict style-src still works
    expect(html).toMatch(/<nav class="m-nav" id="site-nav"[^>]*>[\s\S]*href="\/pricing"/); // links stay in markup for no-JS readers
  }
  const js = read("marketing-site.js");
  expect(js).toContain("prefers-reduced-motion");
  expect(read("design-system.css")).toMatch(/html\.ds-js \[data-reveal\]/); // content is only hidden once the script runs
});

test("homepage tabs, marquee and demo stay accessible", () => {
  const html = read("home.html");
  const tabs = [...html.matchAll(/role="tab" id="([^"]+)" aria-controls="([^"]+)"/g)];
  expect(tabs.length).toBeGreaterThan(1);
  for (const [, tab, panel] of tabs) expect(html).toContain(`role="tabpanel" id="${panel}" aria-labelledby="${tab}"`);
  expect(html).toMatch(/<ul aria-hidden="true">\s*<li><img/); // the marquee copy is hidden from assistive tech
  expect(html).toContain("Example session.");
});

test("the homepage keeps every agent logo as a plain list item", () => {
  const html = read("home.html");
  const items = [...html.matchAll(/<li data-agent-product="([^"]+)"><img class="ds-product-logo"[^>]*alt=""[^>]*><span>([^<]+)<\/span><\/li>/g)];
  expect(items.length).toBe(22);
});

test("public pages share a standardized header nav and footer", () => {
  const pages = [...new Set([...INDEXABLE_PAGE_PATHS.map(path => PUBLIC_PAGE_FILES[path].replace(/^\//, "")), "not-found.html"])];
  expect(pages.length).toBe(9);
  const homeHtml = read("home.html");
  const extractHeader = (html: string) => {
    const match = html.match(/<header\b[^>]*class="m-header"[^>]*>[\s\S]*?<\/header>/);
    expect(match).toBeTruthy();
    return match![0].replace(/\s*aria-current="page"/g, "").replace(/\r\n/g, "\n");
  };
  const extractFooter = (html: string) => {
    const match = html.match(/<footer\b[^>]*class="m-footer"\s+id="open-source-footer"[^>]*>[\s\S]*?<\/footer>/);
    expect(match).toBeTruthy();
    return match![0].replace(/\r\n/g, "\n");
  };
  const canonicalHeader = extractHeader(homeHtml);
  const canonicalFooter = extractFooter(homeHtml);
  expect(canonicalFooter).toContain('href="/guide"');
  expect(canonicalFooter).toContain('href="/app#invite"');
  expect(canonicalFooter).toContain('class="ds-attribution"');

  for (const file of pages) {
    const html = read(file);
    expect(extractHeader(html)).toBe(canonicalHeader);
    expect(extractFooter(html)).toBe(canonicalFooter);
  }
});
