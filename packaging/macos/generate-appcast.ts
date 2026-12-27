#!/usr/bin/env bun
/**
 * Zero-dependency Sparkle 2 appcast.xml generator for Edith macOS releases.
 * Usage:
 *   bun packaging/macos/generate-appcast.ts \
 *     --version 0.2.1 \
 *     --build 5 \
 *     --dmg-url https://engram.ani.computer/downloads/Edith.dmg \
 *     --dmg-path dist/macos/Edith.dmg \
 *     --output dist/macos/appcast.xml
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AppcastInput {
  version: string;
  build: string;
  dmgUrl: string;
  byteLength: number;
  sha256: string;
  title?: string;
  minOs?: string;
  notes?: string;
  edSignature?: string;
  pubDate?: string;
}

const XML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export function escapeXml(value: string): string {
  return String(value).replace(/[&<>"']/g, (ch) => XML_ESCAPE_MAP[ch] ?? ch);
}

function assertNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} must not be empty.`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error(`${label} must not contain control characters.`);
  }
  return trimmed;
}

function validateHttpsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\0]/.test(trimmed)) {
    throw new Error("dmgUrl must be a valid https:// URL without whitespace.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`dmgUrl is not a valid URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`dmgUrl must use https:// (got ${parsed.protocol}).`);
  }
  if (!parsed.hostname) {
    throw new Error("dmgUrl must include a hostname.");
  }
  return trimmed;
}

export function buildAppcastXml(input: AppcastInput): string {
  const version = assertNonEmpty(input.version, "version");
  const build = assertNonEmpty(input.build, "build");
  const dmgUrl = validateHttpsUrl(input.dmgUrl);
  const title = assertNonEmpty(input.title ?? "Edith", "title");
  const minOs = assertNonEmpty(input.minOs ?? "14.0", "minOs");

  if (!Number.isSafeInteger(input.byteLength) || input.byteLength < 0) {
    throw new Error("byteLength must be a non-negative integer.");
  }

  const sha256 = input.sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("sha256 must be a 64-character hexadecimal SHA-256 digest.");
  }

  const pubDate = assertNonEmpty(input.pubDate ?? new Date().toUTCString(), "pubDate");
  const edSignature = input.edSignature?.trim();
  if (edSignature && /[\r\n\0]/.test(edSignature)) {
    throw new Error("edSignature must not contain control characters.");
  }

  const enclosureAttrs = [
    `url="${escapeXml(dmgUrl)}"`,
    `length="${input.byteLength}"`,
    `type="application/octet-stream"`,
  ];
  if (edSignature) {
    enclosureAttrs.push(`sparkle:edSignature="${escapeXml(edSignature)}"`);
  }

  const lines = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">`,
    `  <channel>`,
    `    <title>${escapeXml(title)}</title>`,
    `    <description>${escapeXml(`${title} macOS release updates.`)}</description>`,
    `    <language>en</language>`,
    `    <item>`,
    `      <title>${escapeXml(`${title} ${version} (${build})`)}</title>`,
    `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
    `      <sparkle:shortVersionString>${escapeXml(version)}</sparkle:shortVersionString>`,
    `      <sparkle:version>${escapeXml(build)}</sparkle:version>`,
    `      <sparkle:minimumSystemVersion>${escapeXml(minOs)}</sparkle:minimumSystemVersion>`,
    `      <sparkle:sha256>${escapeXml(sha256)}</sparkle:sha256>`,
  ];

  if (input.notes !== undefined && input.notes.trim().length > 0) {
    lines.push(`      <description>${escapeXml(input.notes)}</description>`);
  }

  lines.push(
    `      <enclosure ${enclosureAttrs.join(" ")} />`,
    `    </item>`,
    `  </channel>`,
    `</rss>`,
    ``,
  );

  return lines.join("\n");
}

function usage(): string {
  return [
    "Usage: bun packaging/macos/generate-appcast.ts [options]",
    "  --version <V>           CFBundleShortVersionString (required)",
    "  --build <N>             CFBundleVersion / Sparkle build number (required)",
    "  --dmg-url <HTTPS_URL>   Public HTTPS download URL for the DMG (required)",
    "  --dmg-path <PATH>       Local DMG path to compute byte length and SHA-256 (required)",
    "  --output <PATH>         Output appcast.xml path (default: stdout)",
    "  --title <TITLE>         Feed title (default: Edith)",
    "  --min-os <VERSION>      Minimum macOS version (default: 14.0)",
    "  --notes <TEXT>          Optional release notes text",
    "  --ed-signature <SIG>    Optional Sparkle EdDSA signature (or SPARKLE_ED_SIGNATURE env)",
    "  --pub-date <RFC2822>    Optional RFC 2822 publication date",
    "  -h, --help              Show this help text",
  ].join("\n");
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      args.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Flag --${key} requires a value.`);
    }
    args[key] = next;
    i += 1;
  }
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  const version = typeof args.version === "string" ? args.version : "";
  const build = typeof args.build === "string" ? args.build : "";
  const dmgUrl = typeof args["dmg-url"] === "string" ? args["dmg-url"] : "";
  const dmgPath = typeof args["dmg-path"] === "string" ? args["dmg-path"] : "";

  if (!version || !build || !dmgUrl || !dmgPath) {
    throw new Error(
      "Missing required flags: --version, --build, --dmg-url, and --dmg-path are required.\n" +
        usage(),
    );
  }

  const stat = statSync(dmgPath);
  if (!stat.isFile()) {
    throw new Error(`dmgPath is not a regular file: ${dmgPath}`);
  }
  const contents = readFileSync(dmgPath);
  const sha256 = createHash("sha256").update(contents).digest("hex");

  const edSignature =
    typeof args["ed-signature"] === "string"
      ? args["ed-signature"]
      : process.env.SPARKLE_ED_SIGNATURE;

  const xml = buildAppcastXml({
    version,
    build,
    dmgUrl,
    byteLength: stat.size,
    sha256,
    title: typeof args.title === "string" ? args.title : "Edith",
    minOs: typeof args["min-os"] === "string" ? args["min-os"] : "14.0",
    notes: typeof args.notes === "string" ? args.notes : undefined,
    edSignature,
    pubDate: typeof args["pub-date"] === "string" ? args["pub-date"] : undefined,
  });

  if (typeof args.output === "string") {
    mkdirSync(dirname(args.output), { recursive: true });
    writeFileSync(args.output, xml, "utf8");
    console.log(`Wrote ${args.output} (${Buffer.byteLength(xml, "utf8")} bytes)`);
  } else {
    process.stdout.write(xml);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}
