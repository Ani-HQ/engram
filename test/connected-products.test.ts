import { describe, expect, test } from "bun:test";
import { connectedProductList } from "../gateway/src/connected-products";
import { publicActivitySnapshot } from "../gateway/src/showcase-view";

describe("current connected product projection", () => {
  test("deduplicates explicit associations with a closed public label vocabulary", () => {
    const result = connectedProductList([
      { kind: "token", agent: "private-owner-device", clientNames: ["Hermes Agent", "open_claw", "private-client-name"] },
      { kind: "token", agent: "another-private-device", harness: "hermes-agent" },
      { kind: "token", agent: "unknown-private-device", clientNames: ["private-client-name"] },
    ]);
    expect(result).toEqual([
      { product: "hermes", label: "Hermes" },
      { product: "openclaw", label: "OpenClaw" },
      { product: "other", label: "Agent" },
    ]);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(connectedProductList([])).toEqual([]);
  });

  test("registered sources win while shared declarations do not inherit historical reports", () => {
    expect(connectedProductList([
      { kind: "token", agent: "registered", harness: "grok-bot", clientNames: ["Cursor"], reportedProducts: ["codex"] },
      { kind: "token", agent: "shared", clientNames: ["OpenClaw", "Hermes Agent"], reportedProducts: ["cursor", "claude-code"] },
    ])).toEqual([
      { product: "grok-bot", label: "Grok Bot" },
      { product: "hermes", label: "Hermes" },
      { product: "openclaw", label: "OpenClaw" },
    ]);
    expect(connectedProductList([
      { kind: "token", agent: "unregistered", clientNames: ["Generic bridge"], reportedProducts: ["custom-private", "open-claw", "codex"] },
    ])).toEqual([{ product: "openclaw", label: "OpenClaw" }]);
  });

  test("hosted OAuth families constrain reporting refinements", () => {
    expect(connectedProductList([
      { kind: "oauth", agent: "opaque", clientName: "Cursor", hostedProvider: "grok", reportedProducts: ["cursor", "grok-bot"] },
      { kind: "oauth", agent: "opaque-two", clientName: "Cursor", hostedProvider: "claude", reportedProducts: ["codex"] },
      { kind: "oauth", agent: "opaque-three", clientName: "Generic bridge", reportedProducts: ["hermes_agent", "opencode"] },
    ])).toEqual([
      { product: "claude", label: "Claude" },
      { product: "grok-bot", label: "Grok Bot" },
      { product: "hermes", label: "Hermes" },
    ]);
  });

  test("registered known Devin and VS Code products keep their public identity without activity reports", () => {
    const products = connectedProductList([
      { kind: "token", agent: "private-devin-key", harness: "devin" },
      { kind: "token", agent: "private-editor-key", harness: "vscode" },
    ]);
    expect(products).toEqual([{ product: "devin", label: "Devin" }, { product: "vscode", label: "Visual Studio Code" }]);
    const snapshot = publicActivitySnapshot({ slug: "known-products", displayName: "Public fixture", bio: "", published: true }, {}, new Date("2026-11-29T00:00:00Z"), { connectedProducts: products.map(row => ({ ...row, label: "Private source label" })) });
    expect(snapshot.connectedProducts).toEqual(products);
    expect(JSON.stringify(snapshot.connectedProducts)).not.toContain("Private");
  });
});
