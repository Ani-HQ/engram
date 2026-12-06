import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { contributionGrid, profileCard, profileSkeleton, publicTokens, updateProfileCard, updateProfileTimes } from "./profile.js";

const dataKey = (key: string) => key.slice(5).replace(/-([a-z])/g, (_: string, letter: string) => letter.toUpperCase());
class Element {
  attrs: Record<string, string> = {}; dataset: Record<string, string> = {}; children: Element[] = []; events: Record<string, Function> = {};
  parentElement: Element | null = null; hidden = false; open = false; tabIndex = -1; text = ""; title = ""; scrollLeft = 0;
  style = { values: {} as Record<string, string>, setProperty: (key: string, value: string) => { this.style.values[key] = value; } };
  constructor(public tag: string, text = "") { this.text = text; }
  set className(value: string) { this.attrs.class = value; }
  get className() { return this.attrs.class || ""; }
  get classList() { return { contains: (name: string) => this.className.split(" ").includes(name) }; }
  get childNodes() { return [...this.children]; }
  get nextSibling() { const siblings = this.parentElement?.children || []; return siblings[siblings.indexOf(this) + 1] || null; }
  setAttribute(key: string, value: string) { this.attrs[key] = value; if (key.startsWith("data-")) this.dataset[dataKey(key)] = value; if (key === "tabindex") this.tabIndex = Number(value); if (key === "hidden") this.hidden = true; }
  removeAttribute(key: string) { delete this.attrs[key]; if (key.startsWith("data-")) delete this.dataset[dataKey(key)]; }
  getAttribute(key: string) { return key.startsWith("data-") ? this.dataset[dataKey(key)] ?? null : this.attrs[key] ?? null; }
  addEventListener(key: string, callback: Function) { this.events[key] = callback; }
  append(...items: Element[]) { items.forEach(item => { item.remove(); item.parentElement = this; this.children.push(item); }); }
  insertBefore(item: Element, before: Element | null) { item.remove(); item.parentElement = this; const index = before ? this.children.indexOf(before) : -1; this.children.splice(index < 0 ? this.children.length : index, 0, item); }
  remove() { if (this.parentElement) { if (this.contains((document as any).activeElement)) (document as any).activeElement = document.body; this.parentElement.children = this.parentElement.children.filter(item => item !== this); } this.parentElement = null; }
  replaceChildren(...items: Element[]) { this.children.forEach(item => item.remove()); this.children = []; this.text = ""; this.append(...items); }
  replaceWith(item: Element) { const parent = this.parentElement; if (parent) { parent.insertBefore(item, this); this.remove(); } }
  get textContent(): string { return this.text + this.children.map(item => item.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(); this.text = value; }
  querySelectorAll(selector: string): Element[] { return all(this).slice(1).filter(item => selector.split(",").some(part => matches(item, part.trim()))); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector: string): Element | null { return matches(this, selector) ? this : this.parentElement?.closest(selector) || null; }
  contains(node: Element | null): boolean { return !!node && all(this).includes(node); }
  focus() { (document as any).activeElement = this; this.events.focus?.({ currentTarget: this }); }
}
const all = (node: Element): Element[] => [node, ...node.children.flatMap(all)];
function matches(node: Element, selector: string): boolean {
  const parts = selector.split(" ");
  if (parts.length > 1) return matches(node, parts.at(-1)!) && !!node.parentElement?.closest(parts.slice(0, -1).join(" "));
  if (selector.startsWith(".")) return node.classList.contains(selector.slice(1));
  const attribute = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
  if (attribute) return node.getAttribute(attribute[1]) !== null && (attribute[2] === undefined || node.getAttribute(attribute[1]) === attribute[2]);
  return node.tag === selector;
}
const original = { Node: globalThis.Node, document: globalThis.document };
beforeEach(() => Object.assign(globalThis, { Node: Element, document: { activeElement: null, createElement: (tag: string) => new Element(tag), createElementNS: (_: string, tag: string) => new Element(tag), createTextNode: (text: string) => new Element("#text", text) } }));
afterEach(() => Object.assign(globalThis, original));
const daily = [{ date: "2026-10-23", count: 1 }, { date: "2026-10-24", count: 2 }, { date: "2026-10-25", count: 3 }];
const event = { id: "a".repeat(32), agent: { product: "codex", label: "Codex" }, agentAlias: "private laptop alias", service: "github", action: "GitHub activity", status: "running", evidence: "reported", updatedAt: "2026-10-25T10:00:00Z", taskTitle: "private task title", resource: "https://private.example/doc" };
const stat = (card: Element, key: string) => card.querySelector(`[data-public-stat="${key}"] [data-counter-digits]`)!.textContent;
const sample = { profile: { displayName: "Ada", bio: "Building useful things.", slug: "ada" }, stats: { totalActions: 6, activeAgents: 1, activeDays: 3 }, daily, tools: [{ category: "code", count: 6 }], live: { workingAgents: 1, recentlyActiveAgents: 1, completedAgents: 1, staleActions: 0 }, activity: { enabled: true, events: [event] } };

test("public bootstrap retains its server loading nodes and settles into retry or real content", async () => {
  const globals = { window: globalThis.window, location: globalThis.location, fetch: globalThis.fetch, EventSource: globalThis.EventSource };
  const events: Record<string, Function> = {};
  const pending: Array<(response: Response) => void> = [];
  const root = new Element("div"); root.dataset.slug = sample.profile.slug;
  const main = new Element("main"); main.setAttribute("class", "public-page");
  const firstPaint = profileSkeleton() as unknown as Element;
  main.append(firstPaint); root.append(main);
  const body = new Element("body"); body.append(root);
  Object.assign(document, {
    body, hidden: false,
    querySelector: (selector: string) => selector === "#public-showcase" ? root : null,
    querySelectorAll: () => [], addEventListener: () => {},
  });
  Object.assign(globalThis, {
    window: { addEventListener: (name: string, callback: Function) => { events[name] = callback; } },
    location: { origin: "https://engram.example" }, EventSource: undefined,
    fetch: () => new Promise<Response>(resolve => pending.push(resolve)),
  });
  try {
    await import("./showcase.js?preserve-server-loading");
    expect(pending).toHaveLength(1);
    expect(root.children[0]).toBe(main);
    expect(root.querySelector("[data-profile-loading]")).toBe(firstPaint);
    expect(firstPaint.getAttribute("aria-busy")).toBe("true");
    expect(firstPaint.textContent).not.toMatch(/\d|tokens|agents connected/i);

    pending.shift()!(new Response(null, { status: 503 }));
    await Bun.sleep(0);
    expect(root.querySelector("[data-profile-loading]")).toBeNull();
    expect(root.textContent).toContain("Couldn’t connect to activity.");
    const retry = root.querySelector("button")!;
    const request = retry.events.click();
    const retryLoading = root.querySelector("[data-profile-loading]");
    expect(retryLoading).not.toBeNull();
    expect(retryLoading).not.toBe(firstPaint);
    expect(pending).toHaveLength(1);
    pending.shift()!(Response.json(sample));
    await request;
    expect(root.querySelector("[data-profile-loading]")).toBeNull();
    expect(root.querySelector(".public-profile")).not.toBeNull();
    expect(root.querySelector("main")!.classList.contains("ds-reveal-content")).toBe(true);
    expect(root.textContent).toContain("Ada");
    expect(root.textContent).not.toContain("Couldn’t connect to activity.");
  } finally {
    events.pagehide?.();
    Object.assign(globalThis, globals);
  }
});

test("settling a public profile keeps focused server navigation attached", async () => {
  const globals = { window: globalThis.window, location: globalThis.location, fetch: globalThis.fetch, EventSource: globalThis.EventSource };
  const events: Record<string, Function> = {};
  let complete!: (response: Response) => void;
  const root = new Element("div"); root.dataset.slug = sample.profile.slug;
  const skip = new Element("a"); skip.className = "ds-button ds-skip-link";
  const header = new Element("header"); header.className = "public-header";
  const home = new Element("a"); home.className = "wordmark";
  const cta = new Element("a", "Make your own"); cta.className = "ds-button public-header-cta";
  header.append(home, cta);
  const main = new Element("main"); main.className = "public-page";
  const firstPaint = profileSkeleton() as unknown as Element; main.append(firstPaint);
  root.append(skip, header, main);
  const body = new Element("body"); body.append(root);
  Object.assign(document, {
    body, hidden: false,
    querySelector: (selector: string) => selector === "#public-showcase" ? root : null,
    querySelectorAll: () => [], addEventListener: () => {},
  });
  Object.assign(globalThis, {
    window: { addEventListener: (name: string, callback: Function) => { events[name] = callback; } },
    location: { origin: "https://engram.example" }, EventSource: undefined,
    fetch: () => new Promise<Response>(resolve => { complete = resolve; }),
  });
  cta.focus();
  try {
    await import("./showcase.js?preserve-loading-navigation");
    expect(root.querySelector("[data-profile-loading]")).toBe(firstPaint);
    expect(document.activeElement).toBe(cta as any);
    complete(Response.json(sample));
    await Bun.sleep(0);
    expect(root.querySelector("[data-profile-loading]")).toBeNull();
    expect(root.querySelector(".public-profile")).not.toBeNull();
    expect(root.querySelector(".ds-skip-link")).toBe(skip);
    expect(root.querySelector(".public-header")).toBe(header);
    expect(header.querySelector(".public-header-cta")).toBe(cta);
    expect(header.querySelector(".wordmark")).toBe(home);
    expect(document.activeElement).toBe(cta as any);
  } finally {
    events.pagehide?.();
    Object.assign(globalThis, globals);
  }
});

describe("public activity profile", () => {
  test("tool activity groups source counts and keeps small Engram shares visible", () => {
    const card = profileCard({ ...sample, tools: [{ category: "memory", count: 3063 }, { category: "tasks", count: 1076 }, { category: "code", count: 3 }] }) as unknown as Element;
    const section = card.querySelector(".profile-category-summary")!;
    expect(section.querySelector("h2")!.textContent).toBe("Tool activity");
    expect(section.querySelector(".profile-coding")).not.toBeNull();
    expect(section.querySelector(".profile-engram")).not.toBeNull();
    expect(section.querySelector("[data-engram-count]")!.textContent).toBe("4,142");
    expect(section.textContent).toContain("not added together");
    const code = section.querySelector(".profile-category-list")!.querySelectorAll(".ds-evidence-row")[2];
    expect(code.textContent).toBe("Code3<1% of Engram actions");
    expect(section.textContent).toContain("Tasks");
    expect(card.querySelector(".profile-history")!.textContent).toContain("<1%");
    updateProfileCard(card, { ...sample, tools: [] });
    expect(section.textContent).toContain("No recorded tool actions yet.");
    expect(section.querySelector("[data-engram-count]")!.textContent).toBe("0");
  });

  test("grouped coding counts retain their source and missing reports never show a zero", () => {
    const coding = { available: true, total: 1200, edits: 100, commands: 300, reads: 600, searches: 200, daily: daily.map(day => ({ ...day, count: 400 })), firstDay: "2026-10-23", lastDay: "2026-10-25", agents: [{ product: "codex", count: 1200 }], source: "local-session-logs" };
    const card = profileCard({ ...sample, coding }) as unknown as Element;
    const section = card.querySelector(".profile-coding")!;
    expect(section.querySelector("[data-coding-count]")!.textContent).toBe("1,200");
    expect(section.textContent).toContain("Codex: 1,200.");
    expect(section.textContent).toContain("Recorded dates: Oct 23–Oct 25 UTC.");
    expect(section.querySelectorAll("dd").map(node => node.textContent)).toEqual(["100", "300", "600", "200"]);
    expect(card.querySelector(".contributions")!.dataset.series).toBe("coding,actions");
    expect(card.querySelector(".contribution-caption")!.textContent).toContain("Coding: 1,200 coding calls · Engram: 6 actions");
    expect(card.querySelector(".profile-rhythm-metric")).toBeNull();
    expect(stat(card, "totalActions")).toBe("6");
    updateProfileCard(card, { ...sample, coding: { ...coding, partial: true } });
    expect(section.querySelector(".profile-coding-partial")!.hidden).toBe(false);
    updateProfileCard(card, sample);
    expect(card.querySelector(".profile-coding")).toBe(section);
    expect(section.querySelector(".profile-coding-total")!.hidden).toBe(true);
    expect(section.querySelector("[data-coding-count]")!.textContent).toBe("");
    expect(section.querySelector(".profile-coding-empty")!.hidden).toBe(false);
    expect(card.querySelector(".contribution-grid")!.children[0].getAttribute("aria-label")).toContain("Coding not reported");
    expect(card.querySelector(".contribution-grid")!.children[0].querySelector('[data-series="coding"]')!.getAttribute("data-unavailable")).toBe("true");
  });

  test("profile photos update without resetting activity or charts and removals use the fallback", () => {
    const photoUrl = `/api/public/activity/ada/photo.png?v=${"a".repeat(64)}`;
    const data = { ...sample, profile: { ...sample.profile, photoUrl } };
    const card = profileCard(data) as unknown as Element;
    const slot = card.querySelector(".profile-identity-photo")!;
    const avatar = slot.children[0], image = avatar.querySelector("img")!;
    const grid = card.querySelector(".contribution-grid")!;
    expect(image.getAttribute("src")).toBe(photoUrl);
    grid.children[1].focus();
    updateProfileCard(card, { ...data, stats: { ...data.stats, totalActions: 8 } });
    expect(slot.children[0]).toBe(avatar); expect(avatar.querySelector("img")).toBe(image);
    expect(document.activeElement).toBe(grid.children[1] as any);
    updateProfileCard(card, { ...data, profile: { ...data.profile, photo: null } });
    expect(slot.querySelector("img")).toBeNull();
    expect(slot.children[0].getAttribute("data-state")).toBe("empty");
    expect(card.querySelector(".contribution-grid")).toBe(grid);
    const draftPhoto = "data:image/png;base64,aGVsbG8=";
    updateProfileCard(card, { ...data, profile: { ...data.profile, photo: draftPhoto } });
    expect(slot.querySelector("img")!.getAttribute("src")).toBe(draftPhoto);
    expect(document.activeElement).toBe(grid.children[1] as any);
  });

  test("renders canonical product/service identities and only safe projected fields", () => {
    const card = profileCard(sample) as unknown as Element;
    expect(card.textContent).toContain("Codex"); expect(card.textContent).toContain("GitHub activity");
    expect(card.textContent).not.toContain("Agent reported"); expect(card.textContent).toContain("In progress");
    expect(all(card).some(node => node.getAttribute("role") === "img" && node.getAttribute("aria-label") === "Codex")).toBe(true);
    expect(card.querySelector("[data-public-event]")!.getAttribute("aria-description")).toContain("Agent-reported activity");
    for (const privateText of ["private laptop alias", "private task title", "private.example"]) {
      expect(card.textContent).not.toContain(privateText);
      expect(JSON.stringify(all(card).map(node => ({ attrs: node.attrs, dataset: node.dataset })))).not.toContain(privateText);
    }
    expect(all(card).some(node => node.attrs["data-brand"] === "codex")).toBe(true);
    expect(card.querySelectorAll("[data-public-event]")).toHaveLength(1);
  });

  test("off and empty states never display event rows, and disabling removes existing content", () => {
    const card = profileCard({ ...sample, activity: { enabled: false, events: [event] } }) as unknown as Element;
    expect(card.querySelectorAll("[data-public-event]")).toHaveLength(0); expect(card.textContent).toContain("Activity streaming is off");
    updateProfileCard(card, sample); expect(card.querySelectorAll("[data-public-event]")).toHaveLength(1);
    updateProfileCard(card, { ...sample, activity: { enabled: false, events: [event] } });
    expect(card.querySelectorAll("[data-public-event]")).toHaveLength(0);
    updateProfileCard(card, { ...sample, activity: { enabled: true, events: [] } });
    expect(card.textContent).toContain("A quiet moment.");
  });

  test("stream changes reuse keyed rows and preserve disclosure, chart selection and keyboard focus", () => {
    const card = profileCard(sample) as unknown as Element;
    const row = card.querySelector("[data-public-event]"), grid = card.querySelector(".contribution-grid")!;
    const history = card.querySelector(".profile-history")!; history.open = true;
    const receipts = card.querySelector(".profile-receipts")!; receipts.open = true;
    const viewport = card.querySelector(".contribution-viewport")!; viewport.scrollLeft = 144;
    grid.children[1].focus();
    const changed = { ...sample, activity: { enabled: true, events: [{ ...event, id: "b".repeat(32), status: "running" }, { ...event, status: "completed" }] } };
    updateProfileCard(card, changed);
    expect(card.querySelectorAll("[data-public-event]")).toHaveLength(2);
    expect(card.querySelector('[data-public-events="recent"]')!.children[0]).toBe(row);
    expect(card.querySelector(".contribution-grid")).toBe(grid); expect(document.activeElement).toBe(grid.children[1] as any);
    expect(card.querySelector(".contribution-viewport")).toBe(viewport); expect(viewport.scrollLeft).toBe(144);
    expect(grid.dataset.selectedDate).toBe("2026-10-24"); expect(history.open).toBe(true); expect(receipts.open).toBe(true);
    updateProfileCard(card, changed);
    expect(card.querySelector('[data-public-events="recent"]')!.children[0]).toBe(row);
  });

  test("the scrollable chart keeps axes together and preserves roving date exploration", () => {
    const days = Array.from({ length: 21 }, (_, index) => ({ date: new Date(Date.UTC(2026, 9, index + 1)).toISOString().slice(0, 10), count: index }));
    const chart = contributionGrid(days) as unknown as Element;
    const viewport = chart.querySelector(".contribution-viewport")!;
    const composition = viewport.querySelector(".contribution-chart")!;
    const grid = composition.querySelector(".contribution-grid")!;
    expect(composition.querySelector(".contribution-months")!.children).toHaveLength(3);
    expect(composition.querySelector(".contribution-weekdays")!.children).toHaveLength(7);
    expect(viewport.getAttribute("role")).toBe("region");
    expect(viewport.getAttribute("aria-label")).toContain("Tap a day or use arrow keys");
    expect(viewport.querySelector(".contribution-caption")).toBeNull();
    expect(chart.querySelector(".contribution-explore")!.textContent).toContain("Tap a day or use arrow keys");
    const key = (value: string) => {
      let prevented = false;
      grid.events.keydown({ key: value, preventDefault: () => { prevented = true; } });
      expect(prevented).toBe(true);
      expect(grid.children.filter(cell => cell.tabIndex === 0)).toHaveLength(1);
    };
    grid.children[20].focus();
    key("ArrowLeft"); expect(document.activeElement).toBe(grid.children[13] as any);
    key("ArrowUp"); expect(document.activeElement).toBe(grid.children[12] as any);
    key("Home"); expect(document.activeElement).toBe(grid.children[0] as any);
    key("ArrowUp"); expect(document.activeElement).toBe(grid.children[0] as any);
    key("End"); expect(document.activeElement).toBe(grid.children[20] as any);
    expect(chart.querySelector(".contribution-caption")!.textContent).toContain("20 actions");
    expect(grid.dataset.selectedDate).toBe("2026-10-21");
  });

  test("chart date-range rollover retains the explored date without stealing focus", () => {
    const card = profileCard(sample) as unknown as Element;
    card.querySelector(".contribution-grid")!.children[1].focus();
    const outside = new Element("button"); outside.focus();
    updateProfileCard(card, { ...sample, daily: [{ date: "2026-10-22", count: 0 }, ...daily] });
    const grid = card.querySelector(".contribution-grid")!;
    expect(grid.dataset.selectedDate).toBe("2026-10-24"); expect(grid.children[2].tabIndex).toBe(0);
    expect(document.activeElement).toBe(outside as any); expect(card.querySelector(".contribution-caption")!.textContent).toContain("2 actions");
  });

  test("Jev summary attribution follows the safe public event without exposing private task fields", () => {
    const safe = { ...event, service: "tasks", action: "Polishing the interface", description: "Making the pixels pull their weight.", summarySource: "jev" };
    const live = { ...sample.live, checkedAt: event.updatedAt };
    const card = profileCard({ ...sample, live, activity: { enabled: true, events: [safe] } }) as unknown as Element;
    expect(card.querySelector(".profile-stage-event")!.textContent).toContain("Polishing the interface");
    expect(card.querySelector(".profile-stage-event")!.textContent).toContain("Jev summary");
    expect(card.textContent).not.toContain(event.taskTitle); expect(card.textContent).not.toContain(event.resource);
    const row = card.querySelector(".profile-stage-event")!;
    updateProfileCard(card, { ...sample, live, activity: { enabled: true, events: [{ ...event, action: "Working on a task", description: "Its details stay private." }] } });
    expect(card.querySelector(".profile-stage-event")).toBe(row);
    expect(row.textContent).not.toContain("Jev summary"); expect(row.textContent).not.toContain("pixels");
    expect(card.textContent).not.toContain("Its details stay private.");
  });

  test("timestamps age quietly and stale reports have an explicit state", () => {
    const card = profileCard({ ...sample, activity: { enabled: true, events: [{ ...event, status: "stale", evidence: "observed" }] } }) as unknown as Element;
    updateProfileTimes(card, Date.parse(event.updatedAt) + 120_000);
    expect(card.textContent).toContain("Update overdue"); expect(card.textContent).toContain("Observed by Engram");
    expect(card.querySelector("[data-public-event]")!.getAttribute("aria-description")).toBe("Observed by Engram");
    expect(card.querySelector("[data-public-time]")!.textContent).toBe("2 minutes ago");
  });

  test("both layouts have a distinct reading order and real empty states", () => {
    const studio = profileCard(sample) as unknown as Element;
    expect(studio.dataset.profileLayout).toBe("studio");
    expect(studio.querySelector(".profile-main")!.children[0].className).toBe("profile-flex");
    expect(studio.querySelector(".profile-main")!.children[1].className).toBe("profile-desk");
    const notes = profileCard({ ...sample, profile: { ...sample.profile, layout: "field-notes", highlights: [] }, activity: { enabled: false, events: [event] } }) as unknown as Element;
    expect(notes.dataset.profileLayout).toBe("field-notes");
    expect(notes.querySelector(".profile-main")!.children[0]).toBe(notes.querySelector(".profile-highlights"));
    expect(notes.querySelector(".profile-main")!.children[1]).toBe(notes.querySelector(".profile-flex"));
    expect(notes.querySelector(".profile-highlights")!.dataset.empty).toBe("true");
    expect(notes.textContent).toContain("Nothing pinned here yet.");
    expect(notes.textContent).toContain("Some work stays behind the scenes.");
    expect(notes.querySelectorAll("[data-public-event]")).toHaveLength(0);
    expect(notes.querySelectorAll("[data-stage-event]")).toHaveLength(0);
    for (const card of [studio, notes]) {
      const overview = card.querySelector(".profile-overview")!;
      expect(overview.parentElement).toBe(card.querySelector(".profile-main"));
      expect(overview.closest("details")).toBeNull();
      expect(card.querySelector(".profile-flex .profile-flex-stats")).not.toBeNull();
      expect(overview.querySelector(".contribution-grid")).not.toBeNull();
    }
    const quiet = profileCard({ ...sample, tools: [], activity: { enabled: true, events: [] } }) as unknown as Element;
    expect(quiet.textContent).toContain("No recorded tool actions yet.");
    expect(quiet.textContent).toContain("A quiet moment.");
    expect(profileCard({ ...sample, profile: { ...sample.profile, layout: "unknown" } }).dataset.profileLayout).toBe("studio");
  });

  test("owner highlights are bounded text DOM and safe public links independent of activity sharing", () => {
    const highlights = [
      { title: '<img src=x onerror="alert(1)">', body: "<script>not executable</script>", url: "https://example.com/work?q=public" },
      { title: "A note", body: "No imported task text.", url: "javascript:alert(1)" },
      { title: "A third note", body: "", url: "https://user:secret@example.com/private" },
      { title: "Beyond the limit", body: "", url: "https://example.com/extra" },
    ];
    for (const layout of ["studio", "field-notes"]) {
      const card = profileCard({ ...sample, profile: { ...sample.profile, layout, highlights }, activity: { enabled: false, events: [event] } }) as unknown as Element;
      expect(card.querySelectorAll("[data-profile-highlight]")).toHaveLength(3);
      expect(card.textContent).toContain(highlights[0].title);
      expect(card.textContent).toContain(highlights[0].body);
      expect(card.textContent).not.toContain("Beyond the limit");
      expect(card.querySelectorAll("script")).toHaveLength(0);
      expect(card.querySelectorAll("img")).toHaveLength(0);
      const links = card.querySelectorAll(".profile-highlight-link");
      expect(links[0].getAttribute("href")).toBe(highlights[0].url);
      expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
      expect(links[1].getAttribute("href")).toBeNull(); expect(links[2].getAttribute("href")).toBeNull();
      expect(card.querySelector(".profile-footnote")!.textContent).toContain("Highlights are chosen by the owner");
      expect(card.querySelectorAll("[data-public-event]")).toHaveLength(0);
      expect(card.querySelectorAll("[data-stage-event]")).toHaveLength(0);
    }
  });

  test("the desk shows at most two fresh safe running actions and keeps the complete recent receipts", () => {
    const events = [0, 1, 2].map(index => ({ ...event, id: String(index).repeat(32) }));
    events.push({ ...event, id: "old".repeat(10), updatedAt: "2026-10-25T09:40:00Z" });
    events.push({ ...event, id: "done".repeat(8), status: "completed" });
    const data = { ...sample, live: { ...sample.live, checkedAt: "2026-10-25T10:05:00Z", freshnessSeconds: 900 }, activity: { enabled: true, events } };
    const card = profileCard(data) as unknown as Element;
    expect(card.querySelectorAll("[data-stage-event]")).toHaveLength(2);
    expect(card.querySelectorAll("[data-public-event]")).toHaveLength(5);
    expect(card.querySelector(".profile-receipts")!.open).toBe(false);
    const stage = card.querySelector("[data-stage-event]");
    const status = stage!.querySelector(".ds-status-text"), mark = stage!.querySelector('[role="img"]');
    updateProfileCard(card, data);
    expect(card.querySelector("[data-stage-event]")).toBe(stage);
    expect(stage!.querySelector(".ds-status-text")).toBe(status);
    expect(stage!.querySelector('[role="img"]')).toBe(mark);
    expect(status!.getAttribute("data-active")).toBe("true");
    updateProfileCard(card, { ...data, live: { ...data.live, checkedAt: "2026-10-25T10:16:00Z" } });
    expect(card.querySelectorAll("[data-stage-event]")).toHaveLength(0);
    expect(card.querySelector(".profile-desk-state")!.hidden).toBe(false);
    expect(card.querySelectorAll("[data-public-event]")).toHaveLength(5);
    updateProfileCard(card, { ...data, activity: { enabled: false, events } });
    expect(card.querySelectorAll("[data-stage-event]")).toHaveLength(0);
    expect(card.querySelectorAll("[data-public-event]")).toHaveLength(0);
  });

  test("only fresh running labels shimmer and expire without a new snapshot", () => {
    const receivedAt = Date.now();
    const data = { ...sample, live: { ...sample.live, checkedAt: "2026-10-25T10:05:00Z", freshnessSeconds: 900 }, activity: { enabled: true, events: [
      event,
      { ...event, id: "old", updatedAt: "2026-10-25T09:40:00Z" },
      ...["completed", "failed", "stale"].map(status => ({ ...event, id: status, status })),
    ] } };
    const card = profileCard(data) as unknown as Element;
    const receipt = (id: string) => card.querySelector(`[data-public-event="${id}"]`)!.querySelector(".ds-status-text")!;
    expect(receipt(event.id).getAttribute("data-active")).toBe("true");
    for (const id of ["old", "completed", "failed", "stale"]) expect(receipt(id).getAttribute("data-active")).toBe("false");
    const label = receipt(event.id);
    updateProfileTimes(card, receivedAt + 11 * 60_000);
    expect(receipt(event.id)).toBe(label);
    expect(label.getAttribute("data-active")).toBe("false");
    expect(card.querySelector("[data-stage-event]")!.querySelector(".ds-status-text")!.getAttribute("data-active")).toBe("false");
    updateProfileCard(card, { ...data, live: { ...data.live, checkedAt: "2026-10-25T10:16:00Z" }, activity: { enabled: true, events: [{ ...event, updatedAt: "2026-10-25T10:16:00Z" }] } });
    expect(receipt(event.id).getAttribute("data-active")).toBe("true");
    expect(card.textContent).toContain("Codex");
    expect(card.querySelector("[data-stage-event]")!.getAttribute("aria-description")).toContain("Agent-reported activity");
  });

  test("repeated snapshots preserve freshness deadlines and update accessible provenance", () => {
    const checkedAt = "2026-10-25T10:05:00Z", receivedAt = Date.parse(checkedAt) + 2 * 3_600_000;
    const clock = spyOn(Date, "now").mockReturnValue(receivedAt);
    try {
      const data = { ...sample, live: { ...sample.live, checkedAt, freshnessSeconds: 900 } };
      const card = profileCard(data) as unknown as Element;
      clock.mockReturnValue(receivedAt + 6 * 60_000);
      updateProfileCard(card, data);
      expect(card.querySelector("[data-stage-event]")!.querySelector(".ds-status-text")!.getAttribute("data-active")).toBe("true");
      clock.mockReturnValue(receivedAt + 11 * 60_000);
      updateProfileCard(card, data);
      for (const selector of ["[data-stage-event]", "[data-public-event]"]) {
        expect(card.querySelector(selector)!.querySelector(".ds-status-text")!.getAttribute("data-active")).toBe("false");
      }
      updateProfileCard(card, { ...data, live: { ...data.live, checkedAt: "2026-10-25T10:16:00Z" }, activity: { enabled: true, events: [{ ...event, updatedAt: "2026-10-25T10:16:00Z", evidence: "observed" }] } });
      for (const selector of ["[data-stage-event]", "[data-public-event]"]) {
        expect(card.querySelector(selector)!.getAttribute("aria-description")).toBe("Observed by Engram");
        expect(card.querySelector(selector)!.getAttribute("title")).toBe("Observed by Engram");
      }
    } finally { clock.mockRestore(); }
  });

  test("the visible overview combines all-time totals with the full supplied twelve-week grid", () => {
    const days = Array.from({ length: 84 }, (_, index) => ({ date: new Date(Date.UTC(2026, 6, index + 1)).toISOString().slice(0, 10), count: index % 4 }));
    const stats = { totalActions: 1234, activeAgents: 9, activeDays: 104 };
    const card = profileCard({ ...sample, stats, daily: days }) as unknown as Element;
    const overview = card.querySelector(".profile-overview")!;
    expect(overview.classList.contains("ds-card")).toBe(false);
    expect(overview.parentElement).toBe(card.querySelector(".profile-main"));
    expect(overview.closest("details")).toBeNull();
    expect(card.querySelector(".profile-weekly")).toBeNull();
    const history = card.querySelector(".profile-history")!;
    expect(history.querySelector(".profile-flex-stats")).toBeNull();
    expect(history.querySelector(".contributions")).toBeNull();
    expect(history.querySelector(".profile-tools")).not.toBeNull();
    expect(card.textContent).not.toContain("A little momentum.");
    const totals = card.querySelector(".profile-flex-stats")!;
    expect(totals.getAttribute("aria-label")).toBe("All-time activity totals");
    expect(stat(totals, "totalActions")).toBe("1,234");
    expect(stat(totals, "activeAgents")).toBe("9");
    expect(stat(totals, "activeDays")).toBe("104");
    expect(totals.querySelector('[data-public-stat="totalActions"] .ds-stat-hero-value')!.getAttribute("title")).toBe("1,234");
    expect(totals.textContent).toContain("Agent actions"); expect(totals.textContent).toContain("Agents"); expect(totals.textContent).toContain("Active days");
    const chart = overview.querySelector(".contributions")!, grid = chart.querySelector(".contribution-grid")!;
    expect(chart.closest("details")).toBeNull();
    expect(chart.textContent).toContain("Last 12 weeks");
    expect(grid.children).toHaveLength(84);
    expect(grid.children[0].dataset.date).toBe(days[0].date);
    expect(grid.children[83].dataset.date).toBe(days[83].date);
    expect(overview.querySelector(".profile-tools")).toBeNull();

    const cells = [...grid.children], viewport = overview.querySelector(".contribution-viewport")!;
    cells[10].focus(); viewport.scrollLeft = 160;
    const changed = days.map((day, index) => index === 10 ? { ...day, count: 20 } : day);
    updateProfileCard(card, { ...sample, stats: { totalActions: 1252, activeAgents: 10, activeDays: 105 }, daily: changed });
    expect(card.querySelector(".profile-overview")).toBe(overview);
    expect(card.querySelector(".contribution-grid")).toBe(grid);
    expect(grid.children.every((cell, index) => cell === cells[index])).toBe(true);
    expect(document.activeElement).toBe(cells[10] as any);
    expect(grid.dataset.selectedDate).toBe(days[10].date);
    expect(grid.children.filter(cell => cell.tabIndex === 0)).toHaveLength(1);
    expect(viewport.scrollLeft).toBe(160);
    expect(chart.querySelector(".contribution-caption")!.textContent).toContain("20 actions");
    expect(stat(totals, "totalActions")).toBe("1,252");
    expect(stat(totals, "activeAgents")).toBe("10");
    expect(stat(totals, "activeDays")).toBe("105");
  });

  test("aggregate-only and zero-activity profiles keep the overview visible without sample activity", () => {
    for (const layout of ["studio", "field-notes"]) {
      const card = profileCard({ ...sample, profile: { ...sample.profile, layout }, activity: { enabled: false, events: [event] } }) as unknown as Element;
      const overview = card.querySelector(".profile-overview")!;
      expect(overview.closest("details")).toBeNull();
      expect(stat(card, "totalActions")).toBe("6");
      expect(overview.querySelector(".contribution-grid")!.children).toHaveLength(daily.length);
      expect(card.querySelectorAll("[data-public-event]")).toHaveLength(0);
      expect(card.querySelectorAll("[data-stage-event]")).toHaveLength(0);

      updateProfileCard(card, { ...sample, profile: { ...sample.profile, layout }, stats: { totalActions: 0, activeAgents: 0, activeDays: 0 }, daily: [], tools: [], activity: { enabled: false, events: [] } });
      expect(card.querySelector(".profile-overview")).toBe(overview);
      for (const key of ["totalActions", "activeAgents", "activeDays"]) expect(stat(card, key)).toBe("0");
      expect(overview.querySelector(".contribution-grid")!.children).toHaveLength(0);
      expect(overview.querySelector(".contribution-caption")!.textContent).toContain("0 actions");
      expect(overview.hidden).toBe(false);
      expect(overview.closest("details")).toBeNull();
    }
  });

  test("switching layouts and updating highlights retains native disclosures, selected dates and focus", () => {
    const highlights = [{ title: "A deliberately public note", body: "An owner-approved sentence. ".repeat(10), url: "https://example.com/first" }];
    const card = profileCard({ ...sample, profile: { ...sample.profile, highlights } }) as unknown as Element;
    const highlight = card.querySelector("[data-profile-highlight]")!, note = highlight.querySelector(".ds-highlight-disclosure")!;
    const history = card.querySelector(".profile-history")!;
    const receipts = card.querySelector(".profile-receipts")!;
    note.open = true; history.open = true; receipts.open = true;
    const chart = card.querySelector(".contribution-grid")!, viewport = card.querySelector(".contribution-viewport")!;
    chart.children[1].focus(); viewport.scrollLeft = 144;
    const selectedCell = chart.children[1], overview = card.querySelector(".profile-overview")!;
    const changed = { ...sample, profile: { ...sample.profile, layout: "field-notes", highlights: [{ ...highlights[0], title: "A revised public note", body: highlights[0].body + "Updated.", url: "" }] } };
    updateProfileCard(card, changed);
    expect(card.querySelector(".profile-main")!.children[0]).toBe(card.querySelector(".profile-highlights"));
    expect(card.querySelector("[data-profile-highlight]")).toBe(highlight);
    expect(note.open).toBe(true); expect(history.open).toBe(true); expect(receipts.open).toBe(true);
    expect(card.querySelector(".contribution-grid")).toBe(chart); expect(chart.dataset.selectedDate).toBe("2026-10-24");
    expect(viewport.scrollLeft).toBe(144); expect(document.activeElement).toBe(selectedCell as any);
    expect(card.querySelector(".profile-overview")).toBe(overview); expect(overview.closest("details")).toBeNull();
    expect(highlight.querySelector(".profile-highlight-link")!.getAttribute("href")).toBeNull();
    expect(highlight.textContent).toContain("A revised public note");
    const outside = new Element("button"); outside.setAttribute("data-date", "2026-10-24"); outside.focus();
    updateProfileCard(card, { ...changed, daily: [{ date: "2026-10-22", count: 0 }, ...daily] });
    expect(document.activeElement).toBe(outside as any);
    expect(card.querySelector(".contribution-viewport")!.scrollLeft).toBe(144);
  });

  test("removed dates and owner notes leave keyboard focus on an available part of the profile", () => {
    const highlights = [{ title: "A public note", body: "A long note. ".repeat(20), url: "" }];
    const card = profileCard({ ...sample, profile: { ...sample.profile, layout: "field-notes", highlights } }) as unknown as Element;
    const highlightHeading = card.querySelector(".profile-highlights")!.querySelector("h2")!;
    highlightHeading.removeAttribute("tabindex");
    card.querySelector(".ds-highlight-disclosure")!.querySelector("summary")!.focus();
    updateProfileCard(card, { ...sample, profile: { ...sample.profile, layout: "field-notes", highlights: [] } });
    expect(document.activeElement).toBe(highlightHeading as any);
    expect(highlightHeading.getAttribute("tabindex")).toBe("-1");
    card.querySelector(".contribution-grid")!.children[0].focus();
    updateProfileCard(card, { ...sample, daily: daily.slice(1) });
    expect(document.activeElement).toBe(card.querySelector(".contribution-grid")!.children[1] as any);
    card.querySelector(".contribution-grid")!.children[0].focus();
    updateProfileCard(card, { ...sample, daily: daily.slice(2) });
    expect(document.activeElement).toBe(card.querySelector(".contribution-grid")!.children[0] as any);
    const studio = profileCard({ ...sample, profile: { ...sample.profile, highlights } }) as unknown as Element;
    studio.querySelector(".ds-highlight-disclosure")!.querySelector("summary")!.focus();
    updateProfileCard(studio, sample);
    expect(document.activeElement).toBe(studio.querySelector(".profile-category-summary")!.querySelector("h2") as any);
  });
});

describe("token flex", () => {
  const tokenDays = daily.map((day, index) => ({ date: day.date, count: (index + 1) * 1_000_000 }));
  const tokens = { enabled: true, total: 1_842_000_000, input: 60_000_000, output: 24_000_000, cacheRead: 1_612_000_000, cacheWrite: 146_000_000, today: 18_400_000, lastHour: 48_000, lastTwoHours: 48_000, todayComplete: true, daily: tokenDays,
    agents: [{ product: "codex", label: "Codex", tokens: 500_000_000 }, { product: "claude-code", label: "Claude Code", tokens: 1_200_000_000 }, { product: "unknown-x", label: "X", tokens: 0 }], updatedAt: "2026-10-25T10:00:00Z", source: "local-session-logs" };
  const connectedProducts = [{ product: "codex", label: "Codex" }, { product: "claude-code", label: "Claude Code" }, { product: "grok-bot", label: "Grok Bot" }];
  const withTokens = { ...sample, stats: { ...sample.stats, completedTasks: 1284 }, tokens, connectedProducts };
  const digits = (node: Element) => node.querySelector("[data-counter-digits]")!.textContent;

  test("older snapshots and owners who turn tokens off show no token numbers at all", () => {
    for (const data of [sample, { ...sample, tokens: { ...tokens, enabled: false } }, { ...sample, tokens: null }]) {
      const card = profileCard(data) as unknown as Element;
      expect(card.querySelector(".profile-flex-hero")!.hidden).toBe(true);
      expect(card.querySelector(".profile-flex")!.dataset.tokens).toBe("false");
      expect(card.querySelector(".profile-tokens")!.hidden).toBe(true);
      expect(card.querySelector(".profile-rhythm-metric")).toBeNull();
      expect(card.querySelector('[data-public-stat="completedTasks"]')!.hidden).toBe(true);
    }
    expect(publicTokens({ tokens: { enabled: "true" } })).toBeNull();
  });

  test("the token total leads the flex band with exact digits, a truthful window and per-agent totals", () => {
    const card = profileCard(withTokens) as unknown as Element;
    const hero = card.querySelector(".profile-flex-hero")!;
    expect(hero.hidden).toBe(false);
    expect(hero.getAttribute("data-emphasis")).toBe("primary");
    expect(digits(hero)).toBe("1,842,000,000");
    expect(hero.querySelector(".ds-stat-hero-value")!.getAttribute("title")).toBe("1,842,000,000 tokens");
    expect(hero.querySelector(".ds-stat-hero-sub")!.textContent).toBe("+48K in the past 2 hours · 18.4M reported today (UTC)");
    expect(hero.querySelector(".ds-live-tag")).toBeNull();
    expect(hero.querySelector(".profile-connected-products")!.textContent).toContain("Connected agents");
    expect(hero.querySelectorAll("[data-logo-key]")).toHaveLength(3);
    expect(card.querySelector(".profile-presence")!.textContent).toBe("1 agent working now");
    expect(stat(card, "completedTasks")).toBe("1,284");
    const summary = card.querySelector(".profile-tokens")!;
    expect(summary.hidden).toBe(false);
    expect(summary.textContent).toContain("local session log");
    expect(summary.querySelector('.profile-token-legend [data-part="cacheRead"] .profile-token-value')!.textContent).toBe("1.61B");
    expect(summary.querySelector(".profile-token-bar")!.getAttribute("aria-label")).toContain("Cache read 88%");
    const rows = summary.querySelectorAll(".profile-token-agent");
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain("Claude Code"); expect(rows[0].textContent).toContain("1.2B");
    expect(rows[1].textContent).toContain("Codex");
    expect(rows[2].textContent).toContain("Grok Bot"); expect(rows[2].textContent).toContain("Not reported");
    expect(summary.querySelector(".profile-token-coverage")!.textContent).toBe("Usage reported for 2 of 3 connected agent types.");
  });

  const history = { available: true, daily: [{ date: daily[2].date, count: 1234 }, { date: daily[0].date, count: 10 }, { date: daily[1].date, count: 20 }], today: 1234, datedTokens: 1264, undatedTokens: tokens.total - 1264, firstDay: daily[0].date, lastDay: daily[2].date, updatedAt: "2026-10-25T11:00:00Z", source: "local-session-logs" };

  test("original-date history drives the calendar and today while canonical all-time totals stay unchanged", () => {
    const card = profileCard({ ...withTokens, tokens: { ...tokens, history } }) as unknown as Element;
    const hero = card.querySelector(".profile-flex-hero")!, summary = card.querySelector(".profile-tokens")!;
    expect(digits(hero)).toBe("1,842,000,000");
    expect(hero.querySelector(".ds-stat-hero-sub")!.textContent).toBe("1,234 today (UTC)");
    expect(summary.dataset.history).toBe("true");
    expect(summary.querySelector('[data-token-moment="today"] .ds-stat-hero-label')!.textContent).toBe("Today (UTC)");
    expect(digits(summary.querySelector('[data-token-moment="today"]')!)).toBe("1,234");
    const undated = summary.querySelector('[data-token-moment="undatedTokens"]')!;
    expect(undated.querySelector(".ds-stat-hero-label")!.textContent).toBe("Undated usage");
    expect(undated.querySelector(".ds-stat-hero-value")!.getAttribute("title")).toBe("1,841,998,736 tokens");
    expect(undated.querySelector(".ds-stat-hero-sub")!.textContent).toBe("Excluded from calendar");
    expect(summary.querySelector('[data-token-moment="lastTwoHours"]')).toBeNull();
    expect(summary.querySelector(".profile-token-freshness")!.textContent).toContain("Recorded dates: Oct 23–Oct 25 UTC");
    expect(summary.querySelector('.profile-token-legend [data-part="cacheRead"] .profile-token-value')!.textContent).toBe("1.61B");
    const days = card.querySelector(".contribution-grid")!.children;
    expect(days[0].getAttribute("aria-label")).toContain("Tokens: 10 tokens");
    expect(days[1].getAttribute("aria-label")).toContain("Tokens: 20 tokens");
    expect(days[2].getAttribute("aria-label")).toContain("Tokens: 1,234 tokens");
    expect(card.querySelector(".contribution-caption")!.textContent).toContain("1,264 tokens");
    expect(card.querySelector(".contribution-caption")!.textContent).not.toContain("9,000,000");
  });

  test("history availability changes preserve moment nodes, selected dates and compatibility with receipt windows", () => {
    const card = profileCard(withTokens) as unknown as Element;
    const grid = card.querySelector(".contribution-grid")!, day = grid.children[1]; day.focus();
    const moment = card.querySelector('[data-token-slot="secondary"]')!;
    updateProfileCard(card, { ...withTokens, tokens: { ...tokens, history: { ...history, today: 0, undatedTokens: 0 } } });
    expect(card.querySelector(".contribution-grid")).toBe(grid); expect(grid.children[1]).toBe(day); expect(document.activeElement).toBe(day as any);
    expect(card.querySelector('[data-token-moment="undatedTokens"]')).toBe(moment); expect(digits(moment)).toBe("0");
    expect(card.querySelector(".profile-flex-hero .ds-stat-hero-sub")!.textContent).toBe("0 today (UTC)");
    expect(card.querySelector(".contribution-caption")!.textContent).toContain("20 tokens");
    updateProfileCard(card, { ...withTokens, tokens: { ...tokens, history: { ...history, available: false } } });
    expect(card.querySelector('[data-token-moment="lastTwoHours"]')).toBe(moment);
    expect(moment.querySelector(".ds-stat-hero-label")!.textContent).toBe("Reported in the past 2 hours");
    expect(card.querySelector(".profile-tokens")!.dataset.history).toBe("false");
    expect(card.querySelector(".profile-flex-hero .ds-stat-hero-sub")!.textContent).toBe("+48K in the past 2 hours · 18.4M reported today (UTC)");
    expect(card.querySelector(".contribution-caption")!.textContent).toContain("2,000,000 tokens");
    expect(document.activeElement).toBe(day as any);
  });

  test("every connected or reported product has a row, missing reports stay unknown and small bars use their exact share", () => {
    const products = ["claude-code", "codex", "cursor", "openclaw", "hermes-agent", "antigravity", "gemini-cli", "windsurf"];
    const data = { ...withTokens, connectedProducts: products.map(product => ({ product, label: "PRIVATE DISPLAY NAME" })), tokens: { ...tokens, history, agents: [{ product: "claude-code", tokens: 1_000_000_000 }, { product: "cursor", tokens: 1 }, { product: "github-copilot", tokens: 2 }, { product: "private-product", label: "PRIVATE DISPLAY NAME", tokens: 50 }] } };
    const card = profileCard(data) as unknown as Element, summary = card.querySelector(".profile-tokens")!;
    const rows = summary.querySelectorAll(".profile-token-agent");
    expect(rows).toHaveLength(10);
    expect(summary.querySelector(".profile-token-coverage")!.textContent).toBe("Usage reported for 2 of 8 connected agent types.");
    expect(summary.textContent).not.toContain("PRIVATE DISPLAY NAME"); expect(summary.textContent).not.toContain("private-product");
    expect(summary.querySelector('[data-product="other"]')!.textContent).toContain("Other agents");
    expect(summary.querySelector('[data-product="hermes"]')!.textContent).toContain("Hermes Agent");
    const cursor = summary.querySelector('[data-product="cursor"]')!;
    expect(cursor.querySelector(".profile-token-agent-count")!.getAttribute("title")).toBe("1 token");
    expect(parseFloat(cursor.querySelector(".profile-token-agent-fill")!.style.values["--share"])).toBeCloseTo(0.0000001, 12);
    expect(summary.querySelector('[data-product="claude-code"] .profile-token-agent-fill')!.style.values["--share"]).toBe("100%");
    const codex = summary.querySelector('[data-product="codex"]')!;
    expect(codex.dataset.reported).toBe("false"); expect(codex.textContent).toContain("Not reported");
    expect(codex.querySelector(".profile-token-agent-bar")).toBeNull(); expect(codex.querySelector(".profile-token-agent-count")!.textContent).not.toBe("0");
    updateProfileCard(card, { ...data, tokens: { ...data.tokens, enabled: false } });
    expect(summary.hidden).toBe(true); expect(summary.querySelector(".profile-token-coverage")!.hidden).toBe(true);
    expect(summary.querySelector(".profile-token-coverage")!.textContent).toBe(""); expect(summary.querySelectorAll(".profile-token-agent")).toHaveLength(0);
    expect(card.querySelector(".contributions")!.querySelector('[data-series="tokens"]')).toBeNull();
    updateProfileCard(card, data);
    expect(summary.hidden).toBe(false); expect(summary.querySelectorAll(".profile-token-agent")).toHaveLength(10);
  });

  test("a token source with no current inventory keeps reported products without inventing coverage", () => {
    const card = profileCard({ ...withTokens, connectedProducts: undefined, tokens: { ...tokens, history } }) as unknown as Element;
    const summary = card.querySelector(".profile-tokens")!;
    expect(summary.querySelectorAll(".profile-token-agent")).toHaveLength(2);
    expect(summary.querySelector(".profile-token-coverage")!.hidden).toBe(true);
    expect(summary.querySelector(".profile-token-coverage")!.textContent).toBe("");
  });

  test("updates replace numbers in place, and switching tokens off hides every token surface", () => {
    const card = profileCard(withTokens) as unknown as Element;
    const hero = card.querySelector(".profile-flex-hero")!;
    updateProfileCard(card, { ...withTokens, tokens: { ...tokens, total: 1_842_500_000, lastHour: 0, lastTwoHours: 0 }, live: { ...sample.live, workingAgents: 0 } });
    expect(card.querySelector(".profile-flex-hero")).toBe(hero);
    expect(digits(hero)).toBe("1,842,500,000");
    expect(hero.querySelector(".ds-live-tag")).toBeNull();
    expect(hero.querySelector(".ds-stat-hero-sub")!.textContent).toBe("18.4M reported today (UTC)");
    updateProfileCard(card, { ...withTokens, tokens: { ...tokens, enabled: false, total: 0 } });
    expect(hero.hidden).toBe(true);
    expect(card.querySelector(".profile-tokens")!.hidden).toBe(true);
    updateProfileCard(card, sample);
    expect(card.querySelector('[data-public-stat="completedTasks"]')!.hidden).toBe(true);
    expect(card.querySelector(".profile-rhythm-metric")).toBeNull();
  });

  test("unknown rolling windows stay unavailable and connected logos remain independent of running reports", () => {
    const data = { ...withTokens, profile: { ...sample.profile, kind: "team" }, tokens: { ...tokens, lastTwoHours: null, todayComplete: false }, activity: { enabled: false, events: [] }, live: { ...sample.live, workingProducts: [{ product: "codex", agents: 1 }] } };
    const card = profileCard(data) as unknown as Element;
    expect(card.querySelector(".profile-crew")).toBeNull();
    expect(card.textContent).not.toContain("Recently building with");
    expect(card.querySelector(".profile-scope")!.textContent).toBe("Team profile");
    const recent = card.querySelector('[data-token-moment="lastTwoHours"]')!;
    expect(recent.querySelector(".ds-stat-hero-value")!.hidden).toBe(true);
    expect(recent.textContent).toContain("Not available yet");
    expect(card.querySelector('[data-token-moment="today"]')!.textContent).toContain("Partial reporting window");
    const marks = card.querySelector(".profile-flex-hero .ds-logo-list")!;
    const items = [...marks.children];
    expect(items).toHaveLength(3);
    expect(marks.textContent).toContain("Grok Bot");
    updateProfileCard(card, { ...data, live: { ...data.live, workingAgents: 0, workingProducts: [] } });
    expect(marks.children).toEqual(items);
    expect(card.querySelector(".profile-flex-hero .ds-live-tag")).toBeNull();
  });

  test("working claims expire at the underlying receipt deadline during a stream outage", () => {
    const receivedAt = Date.now();
    const data = { ...withTokens, live: { ...sample.live, checkedAt: "2026-10-25T10:14:00Z", workingUntil: "2026-10-25T10:15:00Z", workingProducts: [{ product: "codex", agents: 1 }] } };
    const card = profileCard(data) as unknown as Element;
    const marks = card.querySelector(".profile-flex-hero .ds-logo-list")!;
    const items = [...marks.children];
    expect(card.querySelector('[data-working-product="codex"]')!.getAttribute("data-presence")).toBe("working");
    updateProfileTimes(card, receivedAt + 120_000);
    expect(marks.children).toEqual(items);
    expect(card.querySelector(".profile-presence")!.textContent).toContain("Awaiting a fresh activity signal");
    expect(card.querySelector(".profile-working-products")).toBeNull();
    expect(card.querySelector('[data-public-live="workingAgents"]')!.textContent).toBe("—");
    updateProfileCard(card, { ...data, live: { ...data.live, checkedAt: "2026-10-25T10:16:00Z", workingUntil: "2026-10-25T10:30:00Z" } });
    expect(card.querySelector(".profile-flex-hero .ds-live-tag")).toBeNull();
    expect(card.querySelector('[data-public-live="workingAgents"]')!.textContent).toBe("1");
    expect(card.querySelector('[data-working-product="codex"]')!.getAttribute("data-presence")).toBe("working");
  });

  test("header logos use only fresh working products and update independently of the working count", () => {
    const live = { ...sample.live, workingAgents: 3, lastActivityAt: "2026-10-25T10:14:00Z", workingProducts: [
      { product: "codex", agents: 1, label: "Private laptop" },
      { product: "claude-code", agents: 1, label: "Private teammate" },
      { product: "codex", agents: 1 },
      { product: "cursor", agents: 0 },
      { product: "hermes", agents: -1 },
      { product: "private-product", agents: 8, label: "Private project" },
    ] };
    const card = profileCard({ ...withTokens, live }) as unknown as Element;
    const presence = card.querySelector(".profile-presence")!, stack = presence.querySelector(".profile-working-products")!;
    const codex = stack.querySelector('[data-working-product="codex"]')!;
    expect(presence.textContent).toBe("3 agents working now");
    expect(stack.children.map(mark => mark.dataset.workingProduct)).toEqual(["claude-code", "codex"]);
    expect(codex.getAttribute("data-size")).toBe("sm");
    expect(codex.getAttribute("data-presence")).toBe("working");
    expect(codex.getAttribute("title")).toBe("Codex: 2 agents with fresh running reports");
    expect(stack.getAttribute("aria-label")).toContain("Claude Code: 1 agent with a fresh running report");
    expect(stack.getAttribute("aria-label")).not.toContain("Private");
    const date = card.querySelector(".contribution-grid")!.children[1]; date.focus();
    updateProfileCard(card, { ...withTokens, live: { ...live, lastActivityAt: "2026-10-25T10:15:00Z" } });
    expect(card.querySelector(".profile-working-products")).toBe(stack);
    expect(card.querySelector('[data-working-product="codex"]')).toBe(codex);
    expect(document.activeElement).toBe(date as any);
    updateProfileCard(card, { ...withTokens, live: { ...live, workingProducts: [{ product: "codex", agents: 2 }, { product: "hermes-agent", agents: 1, label: "Private alias" }] } });
    expect(stack.children.map(mark => mark.dataset.workingProduct)).toEqual(["codex", "hermes"]);
    expect(stack.children[0]).toBe(codex);
    expect(stack.getAttribute("aria-label")).toContain("Hermes Agent");
    expect(stack.getAttribute("aria-label")).not.toContain("Private alias");
    expect(document.activeElement).toBe(date as any);
  });

  test("empty, recent and quiet snapshots never borrow working logos from connections or activity", () => {
    const card = profileCard({ ...withTokens, live: { ...sample.live, workingProducts: [{ product: "codex", agents: 1 }] } }) as unknown as Element;
    for (const live of [
      { ...sample.live, workingProducts: [] },
      { ...sample.live, workingProducts: null },
      { ...sample.live, workingAgents: 0, workingProducts: [{ product: "codex", agents: 1 }] },
      { workingAgents: 0, recentlyActiveAgents: 0, lastActivityAt: "2026-10-25T10:00:00Z", workingProducts: [{ product: "codex", agents: 1 }] },
      {},
    ]) {
      updateProfileCard(card, { ...withTokens, live });
      expect(card.querySelector(".profile-working-products")).toBeNull();
      expect(card.querySelector(".profile-presence")!.querySelector('[data-presence="working"]')).toBeNull();
      expect(card.querySelectorAll(".profile-connected-products [data-logo-key]")).toHaveLength(3);
    }
    expect(card.querySelector(".profile-presence")!.hidden).toBe(true);
    const connectedMark = card.querySelector(".profile-connected-products .ds-logo-list-mark")!.children[0];
    expect(Number((connectedMark as any).width ?? connectedMark.getAttribute("width"))).toBe(18);
    expect(Number((connectedMark as any).height ?? connectedMark.getAttribute("height"))).toBe(18);
  });

  test("connected products shuffle once per view while snapshots and expiry preserve order, nodes and chart focus", () => {
    const random = spyOn(Math, "random").mockReturnValueOnce(0.8).mockReturnValueOnce(0.1).mockReturnValueOnce(0.6).mockReturnValue(0.5);
    try {
      const card = profileCard(withTokens) as unknown as Element;
      const list = card.querySelector(".profile-flex-hero .ds-logo-list")!;
      const keys = () => list.children.map(item => item.getAttribute("data-logo-key"));
      expect(keys()).toEqual(["claude-code", "grok-bot", "codex"]);
      const items = [...list.children], date = card.querySelector(".contribution-grid")!.children[1];
      date.focus();
      const changed = { ...withTokens, connectedProducts: [...connectedProducts].reverse(), stats: { ...withTokens.stats, totalActions: 99 }, live: { ...sample.live, workingAgents: 0, workingProducts: [] } };
      updateProfileCard(card, changed);
      updateProfileTimes(card, Date.now() + 3_600_000);
      expect(list.children).toEqual(items);
      expect(document.activeElement).toBe(date as any);
      expect(random).toHaveBeenCalledTimes(3);
      updateProfileCard(card, { ...changed, connectedProducts: [...connectedProducts, { product: "hermes-agent", label: "Private source label" }] });
      expect(keys()).toEqual(["claude-code", "hermes", "grok-bot", "codex"]);
      expect(list.textContent).toContain("Hermes Agent"); expect(list.textContent).not.toContain("Private source label");
      expect(list.children[0]).toBe(items[0]); expect(list.children[3]).toBe(items[2]);
      updateProfileCard(card, changed);
      expect(list.children).toEqual(items);
      expect(random).toHaveBeenCalledTimes(4);
      random.mockReturnValueOnce(0.1).mockReturnValueOnce(0.8).mockReturnValueOnce(0.6);
      const another = profileCard(withTokens) as unknown as Element;
      expect(another.querySelector(".profile-flex-hero .ds-logo-list")!.children.map(item => item.getAttribute("data-logo-key"))).toEqual(["codex", "grok-bot", "claude-code"]);
    } finally { random.mockRestore(); }
  });

  test("connected logos require the current closed inventory and never fall back to historical or running agents", () => {
    for (const connectedProducts of [undefined, [], null, [{ product: "private-product", label: "Private identity" }]]) {
      const card = profileCard({ ...withTokens, connectedProducts, agents: [{ product: "cursor", label: "Cursor", agents: 9, actions: 100 }], live: { ...sample.live, workingProducts: [{ product: "codex", agents: 1 }] } }) as unknown as Element;
      const group = card.querySelector(".profile-connected-products")!;
      expect(group.hidden).toBe(true); expect(group.querySelectorAll("[data-logo-key]")).toHaveLength(0);
      expect(group.textContent).not.toContain("Private identity");
      expect(card.querySelector(".profile-flex-hero .ds-live-tag")).toBeNull();
    }
    const products = ["codex", "claude-code", "cursor", "chatgpt", "grok-bot", "grok", "hermes", "openclaw", "gemini-cli", "antigravity", "opencode", "devin", "vscode", "other"];
    const data = { ...withTokens, connectedProducts: [...products, "hermes-agent", "private-product"].map(product => ({ product, label: "PRIVATE TEXT" })) };
    const card = profileCard(data) as unknown as Element, group = card.querySelector(".profile-connected-products")!;
    expect(group.querySelectorAll("[data-logo-key]")).toHaveLength(products.length);
    expect(group.textContent).toContain("Other agents"); expect(group.textContent).not.toContain("PRIVATE TEXT");
    expect(group.textContent).toContain("Visual Studio Code");
    expect(group.querySelector('[data-logo-key="vscode"]')!.querySelector('[data-brand="vscode"]')).not.toBeNull();
    expect(group.querySelector('[data-logo-key="devin"]')!.querySelector('[data-brand="devin"]')).not.toBeNull();
    expect(group.querySelector(".ds-mark-stack")).toBeNull();
    const list = group.querySelector(".ds-logo-list")!;
    updateProfileCard(card, { ...data, connectedProducts: [{ product: "hermes", label: "Hermes Agent" }] });
    expect(list.children).toHaveLength(1); expect(list.textContent).toBe("Hermes Agent");
    updateProfileCard(card, { ...data, connectedProducts: [] });
    expect(group.hidden).toBe(true); expect(list.children).toHaveLength(0);
  });

  test("one calendar aligns dates, independently scales each activity and removes opted-out tokens", () => {
    const coding = { available: true, total: 31, edits: 1, commands: 30, reads: 0, searches: 0, daily: [{ date: daily[2].date, count: 30 }, { date: daily[0].date, count: 1 }] };
    const card = profileCard({ ...withTokens, coding }) as unknown as Element;
    const chart = card.querySelector(".contributions")!, grid = chart.querySelector(".contribution-grid")!;
    expect(card.querySelector(".profile-rhythm-metric")).toBeNull();
    expect(chart.dataset.series).toBe("coding,actions,tokens");
    expect(chart.querySelector(".ds-activity-legend")!.textContent).toBe("CodingEngramTokens");
    expect(grid.children).toHaveLength(3);
    const last = grid.children[2];
    expect(last.getAttribute("aria-label")).toContain("Coding: 30 coding calls · Engram: 3 actions · Tokens: 3,000,000 tokens");
    expect(last.querySelectorAll(".ds-activity-band").map(band => band.getAttribute("data-level"))).toEqual(["4", "4", "4"]);
    expect(grid.children[1].getAttribute("aria-label")).toContain("Coding: 0 coding calls · Engram: 2 actions · Tokens: 2,000,000 tokens");
    expect(chart.querySelector("[data-rhythm=\"best\"]")!.textContent).toContain("Busiest coding day");
    last.focus(); const bands = last.querySelectorAll(".ds-activity-band");
    updateProfileCard(card, { ...withTokens, coding: { ...coding, total: 41, daily: [{ date: daily[2].date, count: 40 }, { date: daily[0].date, count: 1 }] } });
    expect(card.querySelector(".contribution-grid")).toBe(grid); expect(grid.children[2]).toBe(last);
    expect(last.querySelectorAll(".ds-activity-band")).toEqual(bands);
    expect(document.activeElement).toBe(last as any);
    expect(chart.querySelector(".contribution-caption")!.textContent).toContain("40 coding calls");
    updateProfileCard(card, { ...withTokens, coding, tokens: { ...tokens, enabled: false } });
    const hidden = card.querySelector(".contributions")!;
    expect(hidden.dataset.series).toBe("coding,actions");
    expect(hidden.querySelector('[data-series="tokens"]')).toBeNull();
    expect(hidden.querySelector(".contribution-caption")!.textContent).not.toContain("tokens");
    expect(card.querySelector(".contribution-grid")!.dataset.selectedDate).toBe(daily[2].date);
  });

  test("both layouts place the flex band and the token card in reading order", () => {
    const studio = profileCard(withTokens) as unknown as Element;
    const notes = profileCard({ ...withTokens, profile: { ...withTokens.profile, layout: "field-notes" } }) as unknown as Element;
    const order = (card: Element) => card.querySelector(".profile-main")!.children.map(node => node.className.split(" ")[0]);
    expect(order(studio)).toEqual(["profile-flex", "profile-desk", "profile-overview", "profile-category-summary", "profile-tokens", "profile-agents", "profile-highlights"]);
    expect(order(notes)).toEqual(["profile-highlights", "profile-flex", "profile-overview", "profile-desk", "profile-category-summary", "profile-tokens", "profile-agents"]);
  });
});
