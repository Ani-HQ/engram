import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

describe("/download/macos redirect contract", () => {
  test("gateway and dev-server redirect GET/HEAD /download/macos with no-store cache header", () => {
    const webTs = readFileSync(new URL("../gateway/src/web.ts", import.meta.url), "utf8");
    const devTs = readFileSync(new URL("../web/dev-server.ts", import.meta.url), "utf8");
    const configTs = readFileSync(new URL("../gateway/src/config.ts", import.meta.url), "utf8");

    expect(configTs).toContain("https://github.com/Ani-HQ/engram/releases/download/v0.1.0/Engram-macOS-arm64.dmg");
    expect(configTs).toContain("EDITH_MACOS_DMG_URL");
    expect(webTs).toContain('url.pathname === "/download/macos"');
    expect(webTs).toContain('Location: config.macosDownloadUrl');
    expect(webTs).toContain('"Cache-Control": "no-store"');
    expect(devTs).toContain('url.pathname === "/download/macos"');
    expect(devTs).toContain('"Cache-Control": "no-store"');
  });

  test("public config resolver allows only credential-free HTTPS URLs", async () => {
    const prev = process.env.ENGRAM_DB_URL_TEMPLATE;
    const prevLegacy = process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS;
    const prevMode = process.env.ENGRAM_DEPLOYMENT_MODE;
    process.env.ENGRAM_DEPLOYMENT_MODE = "self-hosted";
    process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = "1";
    process.env.ENGRAM_DB_URL_TEMPLATE = "postgresql://demo:demo@127.0.0.1:1/__DB__";
    try {
      const { DEFAULT_MACOS_DMG_URL, resolveMacosDownloadUrl } = await import("../gateway/src/config");
      expect(resolveMacosDownloadUrl("")).toBe(DEFAULT_MACOS_DMG_URL);
      expect(resolveMacosDownloadUrl("http://insecure.example/Edith.dmg")).toBe(DEFAULT_MACOS_DMG_URL);
      expect(resolveMacosDownloadUrl("https://user:pass@example.com/Edith.dmg")).toBe(DEFAULT_MACOS_DMG_URL);
      expect(resolveMacosDownloadUrl("javascript:alert(1)")).toBe(DEFAULT_MACOS_DMG_URL);
      expect(resolveMacosDownloadUrl("https://downloads.edith.example/Edith-macOS-arm64.dmg")).toBe(
        "https://downloads.edith.example/Edith-macOS-arm64.dmg",
      );
    } finally {
      if (prev === undefined) delete process.env.ENGRAM_DB_URL_TEMPLATE; else process.env.ENGRAM_DB_URL_TEMPLATE = prev;
      if (prevLegacy === undefined) delete process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS; else process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = prevLegacy;
      if (prevMode === undefined) delete process.env.ENGRAM_DEPLOYMENT_MODE; else process.env.ENGRAM_DEPLOYMENT_MODE = prevMode;
    }
  });
});
