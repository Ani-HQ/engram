import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  agentUsageView,
  formatRemainingPercent,
  formatResetCountdown,
  quotaTone,
} from "./agent-usage-view.js";

class Element {
  tag: string;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: Element[] = [];
  events: Record<string, Function> = {};
  style: Record<string, string> & { removeProperty: (k: string) => void } = Object.assign({}, {
    removeProperty(k: string) {
      delete this[k];
    },
  });
  text = "";
  constructor(tag: string, text = "") {
    this.tag = tag;
    this.text = text;
  }
  setAttribute(key: string, value: string) {
    this.attrs[key] = String(value);
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  removeAttribute(key: string) {
    delete this.attrs[key];
  }
  addEventListener(key: string, callback: Function) {
    this.events[key] = callback;
  }
  append(...children: (Element | string)[]) {
    for (const value of children) {
      if (value == null) continue;
      this.children.push(value instanceof Element ? value : new Element("#text", String(value)));
    }
  }
  replaceChildren(...children: (Element | null)[]) {
    this.children = [];
    this.text = "";
    for (const value of children) {
      if (value) this.append(value);
    }
  }
  set textContent(value: string) {
    this.text = String(value);
    this.children = [];
  }
  get textContent(): string {
    return this.text + this.children.map(child => child.textContent).join("");
  }
  querySelector(selector: string): Element | null {
    const cls = selector.startsWith(".") ? selector.slice(1) : "";
    for (const child of nodes(this)) {
      if (cls && String(child.attrs.class || "").split(/\s+/).includes(cls)) return child;
    }
    return null;
  }
  fire(type: string) {
    return this.events[type]?.({ currentTarget: this, target: this, preventDefault() {} });
  }
}

const nodes = (node: Element): Element[] => [node, ...node.children.flatMap(nodes)];
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const original = { Node: globalThis.Node, document: globalThis.document };

beforeEach(() => {
  Object.assign(globalThis, {
    Node: Element,
    document: {
      createElement: (tag: string) => new Element(tag),
      createElementNS: (_ns: string, tag: string) => new Element(tag),
      createTextNode: (text: string) => new Element("#text", text),
    },
  });
});

afterEach(() => {
  Object.assign(globalThis, original);
});

describe("agent usage helpers and view", () => {
  test("computes honest quota tones and reset countdown strings", () => {
    expect(quotaTone(76, false)).toBe("accent");
    expect(quotaTone(25, false)).toBe("warning");
    expect(quotaTone(10, false)).toBe("danger");
    expect(quotaTone(5, true)).toBe("neutral");
    expect(formatRemainingPercent(8)).toBe("8% left");
    expect(formatRemainingPercent(64.5)).toBe("64.5% left");

    const now = Date.parse("2026-12-18T05:00:00Z");
    expect(formatResetCountdown("2026-12-18T07:14:00Z", now)).toBe("Resets in 2h 14m");
    expect(formatResetCountdown("2026-12-20T09:00:00Z", now)).toBe("Resets in 2d 4h");
    expect(formatResetCountdown("2026-12-18T04:00:00Z", now)).toBe("Window reset · waiting for next turn");
  });

  test("renders quota meters with severity tones and honest non-quota agent cards", async () => {
    const view = agentUsageView({
      api: {
        agentUsage: async () => ({
          serverNow: "2026-12-18T05:00:00Z",
          agents: [
            {
              harness: "codex",
              label: "Codex",
              host: "MacBook-Pro.local",
              quotaSupported: true,
              source: "codex-session-log",
              planType: "pro",
              windows: [
                { id: "weekly", label: "Weekly limit", usedPercent: 92, remainingPercent: 8, resetsAt: "2026-12-20T09:00:00Z", expired: false },
              ],
              todayTokens: 320_000,
              observedAt: "2026-12-18T04:58:00Z",
            },
            {
              harness: "antigravity",
              label: "Antigravity",
              host: "MacBook-Pro.local",
              quotaSupported: false,
              source: "none",
              planType: null,
              windows: [],
              todayTokens: 1_450_000,
              observedAt: "2026-12-18T04:59:00Z",
            },
          ],
        }),
      },
    });

    await tick();
    const root = view.element as unknown as Element;
    const text = root.textContent;
    expect(text).not.toContain("null");
    expect(text).toContain("Codex");
    expect(text).toContain("8% left");
    expect(text).toContain("Resets in 2d 4h");
    expect(text).toContain("Antigravity");
    expect(text).toContain("Quota not exposed by provider");

    const progressBars = nodes(root).filter(n => n.attrs.role === "progressbar");
    expect(progressBars).toHaveLength(1);
    expect(progressBars[0].attrs["data-tone"]).toBe("danger");
    view.dispose();
  });
});
