import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildAppcastXml, escapeXml } from "../packaging/macos/generate-appcast.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const EXPORT_OPTIONS_PATH = join(REPO_ROOT, "packaging/ios/ExportOptions.plist");
const IOS_SCRIPT_PATH = join(REPO_ROOT, "scripts/build-ios-testflight.sh");
const MACOS_SCRIPT_PATH = join(REPO_ROOT, "scripts/release-macos-dmg.sh");
const APPCAST_SCRIPT_PATH = join(REPO_ROOT, "packaging/macos/generate-appcast.ts");

function runCmd(cmd: string[], env?: Record<string, string | undefined>) {
  return Bun.spawnSync(cmd, {
    cwd: REPO_ROOT,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("packaging/ios/ExportOptions.plist", () => {
  test("contains valid Apple plist targeting App Store Connect with team 3ST4L4QFU7", () => {
    const plist = readFileSync(EXPORT_OPTIONS_PATH, "utf8");
    expect(plist).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(plist).toContain("<!DOCTYPE plist PUBLIC");
    expect(plist).toContain('<plist version="1.0">');
    expect(plist).toMatch(/<key>method<\/key>\s*<string>app-store-connect<\/string>/);
    expect(plist).toMatch(/<key>destination<\/key>\s*<string>export<\/string>/);
    expect(plist).toMatch(/<key>signingStyle<\/key>\s*<string>automatic<\/string>/);
    expect(plist).toMatch(/<key>teamID<\/key>\s*<string>3ST4L4QFU7<\/string>/);
    expect(plist).toMatch(/<key>uploadSymbols<\/key>\s*<true\s*\/>/);
    expect(plist).toMatch(/<key>manageAppVersionAndBuildNumber<\/key>\s*<false\s*\/>/);

    if (process.platform === "darwin") {
      const lint = runCmd(["plutil", "-lint", EXPORT_OPTIONS_PATH]);
      expect(lint.exitCode).toBe(0);
    }
  });
});

describe("packaging/macos/generate-appcast.ts", () => {
  const validSha = "a".repeat(64);

  test("escapeXml escapes all XML special characters", () => {
    expect(escapeXml(`<script>&"'</script>`)).toBe(
      "&lt;script&gt;&amp;&quot;&apos;&lt;/script&gt;",
    );
    expect(escapeXml("plain-text 1.0")).toBe("plain-text 1.0");
  });

  test("buildAppcastXml emits valid Sparkle 2 RSS with signature and escaped fields", () => {
    const xml = buildAppcastXml({
      version: "0.2.1",
      build: "5",
      dmgUrl: "https://engram.ani.computer/downloads/Edith.dmg?channel=stable&arch=arm64",
      byteLength: 12345678,
      sha256: validSha.toUpperCase(),
      title: `Edith <Beta> & "Co"`,
      minOs: "14.0",
      notes: `<script>&"'</script> fixes`,
      edSignature: `sig+"<bad>'&`,
      pubDate: "Sun, 27 Dec 2026 09:00:00 GMT",
    });

    expect(xml).toContain('<?xml version="1.0" encoding="utf-8"?>');
    expect(xml).toContain(
      '<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">',
    );
    expect(xml).toContain(
      '<enclosure url="https://engram.ani.computer/downloads/Edith.dmg?channel=stable&amp;arch=arm64" length="12345678" type="application/octet-stream" sparkle:edSignature="sig+&quot;&lt;bad&gt;&apos;&amp;" />',
    );
    expect(xml).toContain("<sparkle:shortVersionString>0.2.1</sparkle:shortVersionString>");
    expect(xml).toContain("<sparkle:version>5</sparkle:version>");
    expect(xml).toContain("<sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>");
    expect(xml).toContain(`<sparkle:sha256>${validSha}</sparkle:sha256>`);
    expect(xml).toContain("<description>&lt;script&gt;&amp;&quot;&apos;&lt;/script&gt; fixes</description>");
    expect(xml).not.toContain("<script>");
    expect(xml).toContain("<title>Edith &lt;Beta&gt; &amp; &quot;Co&quot;</title>");
  });

  test("buildAppcastXml omits sparkle:edSignature when not provided", () => {
    const xml = buildAppcastXml({
      version: "0.2.1",
      build: "5",
      dmgUrl: "https://engram.ani.computer/downloads/Edith.dmg",
      byteLength: 1024,
      sha256: validSha,
    });

    expect(xml).toContain(
      '<enclosure url="https://engram.ani.computer/downloads/Edith.dmg" length="1024" type="application/octet-stream" />',
    );
    expect(xml).not.toContain("sparkle:edSignature");
    const itemBlock = xml.slice(xml.indexOf("<item>"), xml.indexOf("</item>"));
    expect(itemBlock).not.toContain("<description>");
  });

  test("buildAppcastXml rejects non-HTTPS dmgUrl and invalid SHA-256", () => {
    for (const badUrl of [
      "http://engram.ani.computer/downloads/Edith.dmg",
      "file:///tmp/Edith.dmg",
      "ftp://engram.ani.computer/Edith.dmg",
      "not-a-url",
      "",
    ]) {
      expect(() =>
        buildAppcastXml({
          version: "0.2.1",
          build: "5",
          dmgUrl: badUrl,
          byteLength: 1024,
          sha256: validSha,
        }),
      ).toThrow();
    }

    expect(() =>
      buildAppcastXml({
        version: "0.2.1",
        build: "5",
        dmgUrl: "https://engram.ani.computer/downloads/Edith.dmg",
        byteLength: 1024,
        sha256: "not-a-sha256",
      }),
    ).toThrow();
  });

  test("CLI computes exact byte length and SHA-256 from --dmg-path", () => {
    const dir = mkdtempSync(join(tmpdir(), "edith-appcast-"));
    try {
      const dmgPath = join(dir, "Edith.dmg");
      const outPath = join(dir, "appcast.xml");
      const payload = Buffer.from("edith-release-dmg-fixture-bytes");
      const expectedSha = createHash("sha256").update(payload).digest("hex");
      writeFileSync(dmgPath, payload);

      const res = runCmd(
        [
          "bun",
          APPCAST_SCRIPT_PATH,
          "--version",
          "0.3.0",
          "--build",
          "12",
          "--dmg-url",
          "https://engram.ani.computer/downloads/Edith.dmg",
          "--dmg-path",
          dmgPath,
          "--output",
          outPath,
        ],
        { SPARKLE_ED_SIGNATURE: "env-ed-sig-value" },
      );

      expect(res.exitCode).toBe(0);
      const xml = readFileSync(outPath, "utf8");
      expect(xml).toContain(`length="${payload.byteLength}"`);
      expect(xml).toContain(`<sparkle:sha256>${expectedSha}</sparkle:sha256>`);
      expect(xml).toContain('sparkle:edSignature="env-ed-sig-value"');
      expect(xml).toContain("<sparkle:shortVersionString>0.3.0</sparkle:shortVersionString>");
      expect(xml).toContain("<sparkle:version>12</sparkle:version>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("release shell scripts", () => {
  test("scripts/build-ios-testflight.sh passes syntax check and --dry-run", () => {
    const syntax = runCmd(["bash", "-n", IOS_SCRIPT_PATH]);
    expect(syntax.exitCode).toBe(0);

    const dryRun = runCmd([
      "bash",
      IOS_SCRIPT_PATH,
      "--dry-run",
      "--marketing-version",
      "1.2.0",
      "--build-number",
      "42",
      "--upload",
    ]);
    expect(dryRun.exitCode).toBe(0);
    const out = dryRun.stdout.toString();
    expect(out).toContain("computer.ani.edith.ios");
    expect(out).toContain("3ST4L4QFU7");
    expect(out).toContain("CURRENT_PROJECT_VERSION=42");
    expect(out).toContain("MARKETING_VERSION=1.2.0");
    expect(out).toContain("ExportOptions.plist");
  });

  test("scripts/build-ios-testflight.sh fails cleanly when --upload lacks API key env vars", () => {
    const res = runCmd(["bash", IOS_SCRIPT_PATH, "--upload"], {
      APP_STORE_CONNECT_API_KEY_PATH: "",
      APP_STORE_CONNECT_API_KEY_ID: "",
      APP_STORE_CONNECT_ISSUER_ID: "",
    });
    expect(res.exitCode).not.toBe(0);
    const err = res.stderr.toString();
    expect(err).toContain("APP_STORE_CONNECT_API_KEY_PATH");
    expect(err).toContain("APP_STORE_CONNECT_API_KEY_ID");
    expect(err).toContain("APP_STORE_CONNECT_ISSUER_ID");
  });

  test("scripts/release-macos-dmg.sh passes syntax check and --dry-run", () => {
    const syntax = runCmd(["bash", "-n", MACOS_SCRIPT_PATH]);
    expect(syntax.exitCode).toBe(0);

    const dryRun = runCmd([
      "bash",
      MACOS_SCRIPT_PATH,
      "--dry-run",
      "--version",
      "0.2.1",
      "--build",
      "5",
      "--dmg-url",
      "https://engram.ani.computer/downloads/Edith.dmg",
    ]);
    expect(dryRun.exitCode).toBe(0);
    const out = dryRun.stdout.toString();
    expect(out).toContain("BUILD_RELEASE_ASSETS=1");
    expect(out).toContain("packaging/macos/build-dmg.sh");
    expect(out).toContain("packaging/macos/generate-appcast.ts");
    expect(out).toContain("appcast.xml");
    expect(out).toContain("SHA256SUMS.txt");
    expect(out).toContain("engram-darwin-aarch64.tar.gz");
  });

  test("scripts/release-macos-dmg.sh extracts ${VAR:-default} plist version defaults (0.2.2 build 6)", () => {
    const dryRun = runCmd([
      "bash",
      MACOS_SCRIPT_PATH,
      "--dry-run",
      "--dmg-url",
      "https://github.com/Ani-HQ/engram/releases/download/v0.2.2/Edith-macOS-arm64.dmg",
    ]);
    expect(dryRun.exitCode).toBe(0);
    const out = dryRun.stdout.toString();
    expect(out).toContain("Version:       0.2.2 (6)");
    expect(out).toContain('EDITH_VERSION="0.2.2" EDITH_BUILD="6"');
    expect(out).toContain("--version 0.2.2 --build 6");
  });

  test("scripts/release-macos-dmg.sh rejects non-HTTPS --dmg-url", () => {
    const res = runCmd([
      "bash",
      MACOS_SCRIPT_PATH,
      "--dry-run",
      "--dmg-url",
      "http://engram.ani.computer/downloads/Edith.dmg",
    ]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("https://");
  });

  test("macOS build scripts embed SUFeedURL and default to 0.2.2 build 6", () => {
    for (const relPath of ["packaging/macos/build-dmg.sh", "scripts/build-macos-app.sh"]) {
      const fullPath = join(REPO_ROOT, relPath);
      const syntax = runCmd(["bash", "-n", fullPath]);
      expect(syntax.exitCode).toBe(0);

      const content = readFileSync(fullPath, "utf8");
      expect(content).toContain("<key>SUFeedURL</key><string>https://engram.ani.computer/appcast.xml</string>");
      expect(content).toContain("${EDITH_VERSION:-0.2.2}");
      expect(content).toContain("${EDITH_BUILD:-6}");
    }
  });
});

describe("public macOS download & appcast distribution", () => {
  test("gateway/src/web.ts redirects GET/HEAD /appcast.xml with no-store", () => {
    const webTs = readFileSync(join(REPO_ROOT, "gateway/src/web.ts"), "utf8");
    expect(webTs).toContain('url.pathname === "/appcast.xml" && ["GET", "HEAD"].includes(req.method)');
    expect(webTs).toContain("Location: config.macosAppcastUrl");
    expect(webTs).toContain('"Cache-Control": "no-store"');
  });

  test("DEFAULT_MACOS_DMG_URL and resolveMacosAppcastUrl enforce credential-free HTTPS", async () => {
    const prevDb = process.env.ENGRAM_DB_URL_TEMPLATE;
    const prevLegacy = process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS;
    const prevMode = process.env.ENGRAM_DEPLOYMENT_MODE;
    process.env.ENGRAM_DEPLOYMENT_MODE = "self-hosted";
    process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = "1";
    process.env.ENGRAM_DB_URL_TEMPLATE = "postgresql://demo:demo@127.0.0.1:1/__DB__";
    try {
      const {
        DEFAULT_MACOS_DMG_URL,
        DEFAULT_MACOS_APPCAST_URL,
        resolveMacosAppcastUrl,
        config,
      } = await import("../gateway/src/config.ts");
      expect(DEFAULT_MACOS_DMG_URL).toBe(
        "https://github.com/Ani-HQ/engram/releases/latest/download/Edith-macOS-arm64.dmg",
      );
      expect(DEFAULT_MACOS_APPCAST_URL).toBe(
        "https://github.com/Ani-HQ/engram/releases/latest/download/appcast.xml",
      );
      expect(config.macosAppcastUrl).toBe(resolveMacosAppcastUrl(process.env.EDITH_MACOS_APPCAST_URL));
      expect(resolveMacosAppcastUrl("")).toBe(DEFAULT_MACOS_APPCAST_URL);
      expect(resolveMacosAppcastUrl("   ")).toBe(DEFAULT_MACOS_APPCAST_URL);
      expect(resolveMacosAppcastUrl("http://engram.ani.computer/appcast.xml")).toBe(DEFAULT_MACOS_APPCAST_URL);
      expect(resolveMacosAppcastUrl("file:///tmp/appcast.xml")).toBe(DEFAULT_MACOS_APPCAST_URL);
      expect(resolveMacosAppcastUrl("https://user:pass@engram.ani.computer/appcast.xml")).toBe(
        DEFAULT_MACOS_APPCAST_URL,
      );
      expect(resolveMacosAppcastUrl("not-a-url")).toBe(DEFAULT_MACOS_APPCAST_URL);
      expect(resolveMacosAppcastUrl("https://cdn.example.com/edith/appcast.xml")).toBe(
        "https://cdn.example.com/edith/appcast.xml",
      );
    } finally {
      if (prevDb === undefined) delete process.env.ENGRAM_DB_URL_TEMPLATE;
      else process.env.ENGRAM_DB_URL_TEMPLATE = prevDb;
      if (prevLegacy === undefined) delete process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS;
      else process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = prevLegacy;
      if (prevMode === undefined) delete process.env.ENGRAM_DEPLOYMENT_MODE;
      else process.env.ENGRAM_DEPLOYMENT_MODE = prevMode;
    }
  });
});
