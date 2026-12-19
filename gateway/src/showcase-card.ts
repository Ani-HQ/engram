import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderAsync } from "@resvg/resvg-js";
import { brandCatalog } from "../../web/brand-catalog.js";
import { sourceBrands } from "../../web/tooling.js";
import { compactNumber } from "./compact-number";
import { designColor } from "./design-tokens";
import type { PublicActivity } from "./showcase-view";

export type ShowcaseCardFormat = "og" | "x" | "linkedin" | "ig-post" | "ig-square" | "tiktok";
export type ShowcaseCardTheme = "dark" | "light";

export interface ShowcaseCardFormatSpec {
  id: ShowcaseCardFormat;
  label: string;
  platform: string;
  ratio: string;
  width: number;
  height: number;
  safeNote?: string;
}

export const SHOWCASE_CARD_FORMATS: Record<ShowcaseCardFormat, ShowcaseCardFormatSpec> = {
  og: { id: "og", label: "OG Card", platform: "Link preview", ratio: "1.91:1", width: 1200, height: 630 },
  x: { id: "x", label: "X / Twitter", platform: "X", ratio: "16:9", width: 1600, height: 900 },
  linkedin: { id: "linkedin", label: "LinkedIn", platform: "LinkedIn", ratio: "1.91:1", width: 1200, height: 627 },
  "ig-post": { id: "ig-post", label: "IG Post", platform: "Instagram", ratio: "4:5", width: 1080, height: 1350 },
  "ig-square": { id: "ig-square", label: "IG Square", platform: "Instagram", ratio: "1:1", width: 1080, height: 1080 },
  tiktok: {
    id: "tiktok",
    label: "TikTok / Story",
    platform: "TikTok & Stories",
    ratio: "9:16",
    width: 1080,
    height: 1920,
    safeNote: "Content framed inside 9:16 safe zones (top 220px & bottom 280px kept clear for platform UI).",
  },
};

export const SHOWCASE_CARD_THEMES: readonly ShowcaseCardTheme[] = ["dark", "light"];

export function parseShowcaseCardFormat(raw: string | null | undefined): ShowcaseCardFormat | null {
  if (raw === null || raw === undefined || raw === "") return "og";
  return Object.hasOwn(SHOWCASE_CARD_FORMATS, raw) ? raw as ShowcaseCardFormat : null;
}

export function parseShowcaseCardTheme(raw: string | null | undefined): ShowcaseCardTheme | null {
  if (raw === null || raw === undefined || raw === "") return "dark";
  return raw === "dark" || raw === "light" ? raw : null;
}

export function sanitizeCardFilenamePart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "profile";
}

export function showcaseCardVersion(activity: PublicActivity): string {
  const payload = JSON.stringify([
    activity.profile.slug,
    activity.profile.displayName,
    activity.profile.bio,
    activity.profile.photoUrl,
    activity.profile.kind,
    activity.stats.totalActions,
    activity.stats.activeAgents,
    activity.stats.activeDays,
    activity.stats.completedTasks,
    activity.tokens?.enabled === true ? activity.tokens.total : 0,
    activity.updatedAt,
  ]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 10);
}

const EDITH_MARK_FALLBACK = "M38.02 28.09C37.16 31.72 33.78 34.32 30.29 34.98C35.22 37.60 41.29 34.40 43.47 29.63C44.92 26.45 44.99 22.61 43.45 19.45C42.42 17.34 40.64 15.57 38.48 14.68C23.55 8.53 11.83 27.95 18.49 40.75C24.99 53.25 43.00 51.15 50.52 40.97L51.65 41.88C50.55 43.50 49.19 44.93 47.74 46.26C37.11 55.99 17.15 53.75 13.05 38.69C12.40 36.29 12.15 33.77 12.27 31.28C13.04 15.86 32.76 5.25 44.86 15.41C47.35 17.50 48.71 20.72 48.72 23.97C48.73 29.22 45.21 33.73 40.75 36.13C35.48 38.96 27.59 39.46 23.60 34.26C23.55 27.20 33.05 22.33 38.02 28.09ZM25.84 31.38C28.29 34.27 32.99 33.48 34.85 30.35C32.56 27.41 27.47 28.06 25.84 31.38Z";
const EDITH_MARK_PATH = (() => {
  try {
    const svg = readFileSync(resolve(import.meta.dir, "../../web/brand/engram-mark.svg"), "utf8");
    return svg.match(/<path\b[^>]*\bd="([^"]+)"/i)?.[1] || EDITH_MARK_FALLBACK;
  } catch {
    return EDITH_MARK_FALLBACK;
  }
})();

// Share card fonts are static Inter cuts: resvg ignores the weight axis of InterVariable.
const CARD_FONTS = resolve(import.meta.dir, "../assets/card-fonts");
const CARD_FONT = "Inter Variable Display, Inter, Arial, sans-serif";
const brandFiles = new Map<string, string | null>();

function brandMark(product: string): { uri: string; mono: boolean } | null {
  const brand = Object.hasOwn(sourceBrands, product) ? sourceBrands[product as keyof typeof sourceBrands] : null;
  const entry = brand && Object.hasOwn(brandCatalog, brand) ? (brandCatalog as Record<string, { file: string; tone: string }>)[brand] : null;
  if (!entry || !/^[a-z0-9-]+\.(?:svg|png)$/.test(entry.file)) return null;
  if (!brandFiles.has(entry.file)) {
    const mime = entry.file.endsWith(".png") ? "image/png" : "image/svg+xml";
    try { brandFiles.set(entry.file, `data:${mime};base64,${readFileSync(resolve(import.meta.dir, "../../web/vendor/brands", entry.file)).toString("base64")}`); }
    catch { brandFiles.set(entry.file, null); }
  }
  const uri = brandFiles.get(entry.file);
  return uri ? { uri, mono: entry.tone === "mono" } : null;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

function publishedTokenTotal(activity: PublicActivity): number {
  return activity.tokens?.enabled === true && activity.tokens.total > 0 ? activity.tokens.total : 0;
}

// Mirrors activityRhythm() in web/profile.js: UTC days, and a streak that ended
// yesterday still counts because today may be in progress.
function computeStreaks(daily: { date: string; count: number }[]) {
  let current = 0, longest = 0, run = 0;
  let best: { date: string; count: number } | null = null;
  for (const day of daily) {
    if (day.count > 0) {
      run++;
      if (run > longest) longest = run;
      if (!best || day.count > best.count) best = day;
    } else {
      run = 0;
    }
  }
  let idx = daily.length - 1;
  if (idx >= 0 && !(daily[idx].count > 0)) idx--;
  while (idx >= 0 && daily[idx].count > 0) { current++; idx--; }
  return { current, longest, best };
}

// Rough Inter advance widths in em, enough to fit and wrap short profile text.
function textUnits(text: string): number {
  return Array.from(text).reduce((sum, char) => sum + (/[^\u0000-ÿ]/.test(char) ? 1.08 : /[MW@%]/.test(char) ? 0.88 : /[il.,'!|:;]/.test(char) ? 0.27 : char === " " ? 0.25 : /[A-Z0-9]/.test(char) ? 0.65 : /[mw]/.test(char) ? 0.78 : 0.52), 0);
}

function clip(text: string, units: number): string {
  if (textUnits(text) <= units) return text;
  const chars = Array.from(text);
  while (chars.length && textUnits(chars.join("") + "…") > units) chars.pop();
  return chars.join("").trimEnd() + "…";
}

function wrapLines(text: string, units: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean), out: string[] = [];
  let line = "";
  for (const [index, word] of words.entries()) {
    const next = line ? `${line} ${word}` : word;
    if (textUnits(next) <= units || !line) { line = next; continue; }
    if (out.length === maxLines - 1) { out.push(clip(`${line} ${words.slice(index).join(" ")}`, units)); return out; }
    out.push(line); line = word;
  }
  if (line) out.push(out.length === maxLines - 1 ? clip(line, units) : line);
  return out.slice(0, maxLines);
}

function fmtDate(iso: string): string {
  try {
    return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  } catch { return iso; }
}

function pct(part: number, total: number): string {
  if (!(total > 0) || !(part > 0)) return "0%";
  const value = (part / total) * 100;
  return value < 1 ? "<1%" : `${Math.round(value)}%`;
}

function safeColor(token: string, fallback: string): string {
  try { return designColor(token); } catch { return fallback; }
}

interface CardPalette {
  theme: ShowcaseCardTheme;
  paper: string;
  panel: string;
  tile: string;
  ink: string;
  muted: string;
  subtle: string;
  accent: string;
  accentSoft: string;
  hairline: string;
  line: string;
  dotOpacity: number;
  glowOpacity: number;
  invertMono: boolean;
  markBg: string;
  markInk: string;
}

function paletteFor(theme: ShowcaseCardTheme): CardPalette {
  if (theme === "light") {
    return {
      theme,
      paper: "#fafbfa",
      panel: "#ffffff",
      tile: "#f1f4f2",
      ink: "#111615",
      muted: "#525e5a",
      subtle: "#6d7874",
      accent: "#0f7a53",
      accentSoft: "rgba(15, 122, 83, 0.10)",
      hairline: "rgba(17, 22, 21, 0.10)",
      line: "rgba(17, 22, 21, 0.16)",
      dotOpacity: 0.08,
      glowOpacity: 0.10,
      invertMono: false,
      markBg: "#13261E",
      markInk: "#F6F8F7",
    };
  }
  return {
    theme,
    paper: safeColor("paper", "#111313"),
    panel: "#151918",
    tile: "#0d100f",
    ink: safeColor("ink", "#ededed"),
    muted: safeColor("muted", "#94a09b"),
    subtle: "#67736e",
    accent: safeColor("accent", "#77d9ad"),
    accentSoft: "rgba(119, 217, 173, 0.12)",
    hairline: "rgba(237, 237, 237, 0.09)",
    line: "rgba(237, 237, 237, 0.16)",
    dotOpacity: 0.085,
    glowOpacity: 0.16,
    invertMono: true,
    markBg: "#13261E",
    markInk: "#F6F8F7",
  };
}

const ICONS = {
  flame: `<path d="M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4"/>`,
  trophy: `<path d="M10 14.66V17a1 1 0 0 1-1 1 2 2 0 0 0-2 2v2"/><path d="M14 14.66V17a1 1 0 0 0 1 1 2 2 0 0 1 2 2v2"/><path d="M17.916 10H19.5A2.5 2.5 0 0 0 22 7.5V5a1 1 0 0 0-1-1h-3"/><path d="M4 22h16"/><path d="M6 9a6 6 0 0 0 12 0V3a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1z"/><path d="M6.084 10H4.5A2.5 2.5 0 0 1 2 7.5V5a1 1 0 0 1 1-1h3"/>`,
  zap: `<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>`,
  bot: `<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>`,
};

const CATEGORY_LABELS: Record<string, string> = {
  code: "Code", files: "Files", email: "Email", calendar: "Calendar", cloud: "Cloud",
  browser: "Browser", data: "Data", memory: "Memory", tasks: "Tasks", other: "Other",
};

interface MixSegment { label: string; value: number; display: string; opacity: number; }

function mixData(activity: PublicActivity): { title: string; eyebrow: string; totalLabel: string; segments: MixSegment[] } | null {
  const tokens = publishedTokenTotal(activity);
  if (tokens > 0) {
    const t = activity.tokens;
    const sum = Math.max(1, t.input + t.output + t.cacheRead + t.cacheWrite);
    const items: MixSegment[] = [
      { label: "Input", value: t.input, display: compactNumber(t.input), opacity: 1.0 },
      { label: "Output", value: t.output, display: compactNumber(t.output), opacity: 0.68 },
      { label: "Cache read", value: t.cacheRead, display: compactNumber(t.cacheRead), opacity: 0.42 },
      { label: "Cache write", value: t.cacheWrite, display: compactNumber(t.cacheWrite), opacity: 0.22 },
    ].filter(s => s.value > 0);
    if (items.length) return { title: "Token mix", eyebrow: "02 // TOKEN MIX", totalLabel: `${compactNumber(sum)} TOTAL`, segments: items };
  }
  if (activity.coding?.available && activity.coding.total > 0) {
    const c = activity.coding;
    const items: MixSegment[] = [
      { label: "Edits", value: c.edits, display: compactNumber(c.edits), opacity: 1.0 },
      { label: "Commands", value: c.commands, display: compactNumber(c.commands), opacity: 0.68 },
      { label: "Reads", value: c.reads, display: compactNumber(c.reads), opacity: 0.42 },
      { label: "Searches", value: c.searches, display: compactNumber(c.searches), opacity: 0.22 },
    ].filter(s => s.value > 0);
    if (items.length) return { title: "Coding calls", eyebrow: "02 // LOCAL TELEMETRY", totalLabel: `${compactNumber(c.total)} CALLS`, segments: items };
  }
  const tools = (activity.tools || []).filter(t => t.count > 0).sort((a, b) => b.count - a.count).slice(0, 4);
  if (tools.length) {
    const sum = tools.reduce((acc, item) => acc + item.count, 0);
    const opacities = [1.0, 0.68, 0.42, 0.24];
    return {
      title: "Tool distribution",
      eyebrow: "02 // TOOL MIX",
      totalLabel: `${compactNumber(sum)} ACTIONS`,
      segments: tools.map((item, i) => ({
        label: CATEGORY_LABELS[item.category] || item.category,
        value: item.count,
        display: compactNumber(item.count),
        opacity: opacities[i] ?? 0.24,
      })),
    };
  }
  return null;
}

function crewLabel(labels: string[], rest: number, units: number): string {
  for (let shown = labels.length; shown > 0; shown--) {
    const hidden = labels.length - shown;
    const text = labels.slice(0, shown).join(", ") + (hidden ? ` and ${hidden} more` : "");
    if (textUnits(text) <= units) return text;
  }
  return labels.length ? "" : `${rest} connected ${rest === 1 ? "agent" : "agents"}`;
}

function renderCrosshairs(x: number, y: number, w: number, h: number, color: string): string {
  const s = 6;
  const pts = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]];
  return pts.map(([px, py]) =>
    `<path d="M${px - s} ${py}H${px + s}M${px} ${py - s}V${py + s}" stroke="${color}" stroke-width="1.2"/>`
  ).join("");
}

function renderShell(spec: ShowcaseCardFormatSpec, p: CardPalette, activity: PublicActivity, content: string, frame?: { x: number; y: number; w: number; h: number }): string {
  const { width: W, height: H } = spec;
  const name = escapeXml(activity.profile.displayName || activity.profile.slug);
  const f = frame || { x: 24, y: 24, w: W - 48, h: H - 48 };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${name} agent telemetry">
<defs>
<radialGradient id="glowA" cx="0.16" cy="0.08" r="0.68"><stop offset="0" stop-color="${p.accent}" stop-opacity="${p.glowOpacity}"/><stop offset="1" stop-color="${p.accent}" stop-opacity="0"/></radialGradient>
<radialGradient id="glowB" cx="0.88" cy="0.92" r="0.55"><stop offset="0" stop-color="${p.accent}" stop-opacity="${(p.glowOpacity * 0.55).toFixed(3)}"/><stop offset="1" stop-color="${p.accent}" stop-opacity="0"/></radialGradient>
<radialGradient id="fade" cx="0.48" cy="0.42" r="0.65"><stop offset="0.2" stop-color="#fff"/><stop offset="1" stop-color="#000"/></radialGradient>
<mask id="dotmask"><rect width="${W}" height="${H}" fill="url(#fade)"/></mask>
<pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="12" cy="12" r="1.05" fill="${p.ink}" fill-opacity="${p.dotOpacity}"/></pattern>
<filter id="invert" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="-1 0 0 0 1 0 -1 0 0 1 0 0 -1 0 1 0 0 0 1 0"/></filter>
</defs>
<rect width="${W}" height="${H}" fill="${p.paper}"/>
<rect width="${W}" height="${H}" fill="url(#dots)" mask="url(#dotmask)"/>
<rect width="${W}" height="${H}" fill="url(#glowA)"/>
<rect width="${W}" height="${H}" fill="url(#glowB)"/>
<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="18" fill="none" stroke="${p.hairline}"/>
${renderCrosshairs(f.x, f.y, f.w, f.h, p.line)}
<g font-family="${CARD_FONT}" fill="${p.ink}">
${content}
</g>
</svg>`;
}

function renderBrandHeader(p: CardPalette, activity: PublicActivity, opts: { x: number; y: number; w: number; host: string; compact?: boolean }): string {
  const { x, y, w, host, compact } = opts;
  const markSize = compact ? 34 : 38;
  const wordSize = compact ? 22 : 24;
  const working = activity.live?.workingAgents || 0;
  const badgeText = working > 0
    ? `LIVE · ${working} WORKING`
    : activity.profile.kind === "team" ? "TEAM TELEMETRY" : "VERIFIED LEDGER";
  const address = host ? clip(`${host}/u/${activity.profile.slug}`, compact ? 32 : 36) : "";
  const badgeFontSize = compact ? 10.5 : 11;
  const badgeTracking = 1.05;
  const badgeW = Math.ceil(textUnits(badgeText) * badgeFontSize + (badgeText.length - 1) * badgeTracking + 44);
  const hostW = host && !compact ? Math.ceil(textUnits(address) * 15.2 + 24) : 0;
  const badgeX = x + w - badgeW - hostW;

  const markScale = (markSize / 64).toFixed(4);
  return `<g>
<g transform="translate(${x} ${y})">
  <rect width="${markSize}" height="${markSize}" rx="${compact ? 9 : 10}" fill="${p.markBg}" stroke="${p.line}"/>
  <g transform="scale(${markScale})"><path d="${EDITH_MARK_PATH}" fill="${p.markInk}" fill-rule="evenodd"/></g>
</g>
<text x="${x + markSize + 12}" y="${y + (compact ? 25 : 28)}" font-size="${wordSize}" font-weight="600">edith</text>
<text x="${x + markSize + 82}" y="${y + (compact ? 23 : 25)}" font-size="11.5" font-weight="600" letter-spacing="1.4" fill="${p.subtle}">// AGENT LEDGER</text>
<rect x="${badgeX}" y="${y + 4}" width="${badgeW}" height="${compact ? 26 : 30}" rx="${compact ? 13 : 15}" fill="${working > 0 ? p.accentSoft : p.tile}" stroke="${working > 0 ? p.accent : p.line}" stroke-opacity="${working > 0 ? 0.55 : 1}"/>
<circle cx="${badgeX + 14}" cy="${y + (compact ? 17 : 19)}" r="4" fill="${working > 0 ? p.accent : p.muted}"/>
<text x="${badgeX + 26}" y="${y + (compact ? 21 : 23)}" font-size="${badgeFontSize}" font-weight="600" letter-spacing="${badgeTracking}" fill="${working > 0 ? p.accent : p.muted}">${escapeXml(badgeText)}</text>
${host && !compact ? `<text x="${x + w}" y="${y + 24}" font-size="15" fill="${p.muted}" text-anchor="end">${escapeXml(address)}</text>` : ""}
</g>`;
}

function renderIdentity(p: CardPalette, activity: PublicActivity, opts: {
  x: number; y: number; maxW: number; photoData?: string | null; nameMax: number; bioLines: number; bioSize: number; avatarSize: number; clipId: string; centered?: boolean;
}): { svg: string; height: number } {
  const { x, y, maxW, photoData, nameMax, bioLines, bioSize, avatarSize, clipId, centered } = opts;
  const name = activity.profile.displayName || activity.profile.slug;
  const hasPhoto = Boolean(photoData);

  if (centered) {
    const cx = x + maxW / 2;
    let cursorY = y;
    const parts: string[] = [];
    if (hasPhoto) {
      parts.push(`<defs><clipPath id="${clipId}"><circle cx="${cx}" cy="${cursorY + avatarSize / 2}" r="${avatarSize / 2}"/></clipPath></defs>`);
      parts.push(`<image href="${photoData}" x="${cx - avatarSize / 2}" y="${cursorY}" width="${avatarSize}" height="${avatarSize}" clip-path="url(#${clipId})" preserveAspectRatio="xMidYMid slice"/>`);
      parts.push(`<circle cx="${cx}" cy="${cursorY + avatarSize / 2}" r="${avatarSize / 2}" fill="none" stroke="${p.accent}" stroke-opacity="0.45" stroke-width="2"/>`);
      cursorY += avatarSize + 24;
    }
    const lines = wrapLines(name, (maxW * 0.92) / (nameMax * 0.96), 2);
    const size = Math.min(nameMax, (maxW * 0.94) / Math.max(1, ...lines.map(textUnits)));
    lines.forEach((line, i) => {
      parts.push(`<text x="${cx}" y="${cursorY + size * 0.85 + i * size * 1.12}" font-size="${size.toFixed(1)}" font-weight="600" text-anchor="middle">${escapeXml(line)}</text>`);
    });
    cursorY += lines.length * size * 1.12 + 10;
    parts.push(`<text x="${cx}" y="${cursorY + 18}" font-size="22" font-weight="400" fill="${p.accent}" text-anchor="middle">@${escapeXml(activity.profile.slug)}</text>`);
    cursorY += 36;
    if (activity.profile.bio && bioLines > 0) {
      const bLines = wrapLines(activity.profile.bio, (maxW * 0.86) / (bioSize * 0.96), bioLines);
      cursorY += 12;
      bLines.forEach((line, i) => {
        parts.push(`<text x="${cx}" y="${cursorY + bioSize * 0.9 + i * bioSize * 1.42}" font-size="${bioSize}" fill="${p.muted}" text-anchor="middle">${escapeXml(line)}</text>`);
      });
      cursorY += bLines.length * bioSize * 1.42;
    }
    return { svg: parts.join(""), height: cursorY - y };
  }

  const textX = hasPhoto ? x + avatarSize + 22 : x;
  const nameAvailW = maxW - (hasPhoto ? avatarSize + 22 : 0);
  let nameSize = Math.min(nameMax, nameAvailW / Math.max(1, textUnits(name)));
  let nameLines = [name];
  if (nameSize < nameMax * 0.72) {
    nameLines = wrapLines(name, nameAvailW / (nameMax * 0.74), 2);
    nameSize = Math.min(nameMax * 0.78, nameAvailW / Math.max(1, ...nameLines.map(textUnits)));
  }
  const blockH = Math.max(hasPhoto ? avatarSize : 0, nameLines.length * nameSize * 1.12 + 30);
  const parts: string[] = [];
  if (hasPhoto) {
    parts.push(`<defs><clipPath id="${clipId}"><circle cx="${x + avatarSize / 2}" cy="${y + avatarSize / 2}" r="${avatarSize / 2}"/></clipPath></defs>`);
    parts.push(`<image href="${photoData}" x="${x}" y="${y}" width="${avatarSize}" height="${avatarSize}" clip-path="url(#${clipId})" preserveAspectRatio="xMidYMid slice"/>`);
    parts.push(`<circle cx="${x + avatarSize / 2}" cy="${y + avatarSize / 2}" r="${avatarSize / 2}" fill="none" stroke="${p.line}" stroke-width="1.5"/>`);
  }
  const baseLineY = y + (hasPhoto && nameLines.length === 1 ? avatarSize * 0.56 : nameSize * 0.86);
  nameLines.forEach((line, i) => {
    parts.push(`<text x="${textX}" y="${baseLineY + i * nameSize * 1.12}" font-size="${nameSize.toFixed(1)}" font-weight="600">${escapeXml(line)}</text>`);
  });
  const slugY = baseLineY + (nameLines.length - 1) * nameSize * 1.12 + 28;
  parts.push(`<text x="${textX}" y="${slugY}" font-size="19" fill="${p.muted}">@${escapeXml(activity.profile.slug)}</text>`);
  let totalH = Math.max(blockH, slugY - y + 8);
  if (activity.profile.bio && bioLines > 0) {
    const bioY = y + totalH + 14;
    const bLines = wrapLines(activity.profile.bio, maxW / (bioSize * 0.98), bioLines);
    bLines.forEach((line, i) => {
      parts.push(`<text x="${x}" y="${bioY + bioSize * 0.88 + i * bioSize * 1.38}" font-size="${bioSize}" fill="${p.muted}">${escapeXml(line)}</text>`);
    });
    totalH = (bioY - y) + bLines.length * bioSize * 1.38;
  }
  return { svg: parts.join(""), height: totalH };
}

function buildHeroStats(activity: PublicActivity, maxCount: 3 | 4): { value: string; label: string; sub?: string }[] {
  const n = (v: number) => v.toLocaleString("en-US");
  const tokens = publishedTokenTotal(activity);
  const { stats } = activity;
  const rows: { value: string; label: string; sub?: string }[] = [];
  if (tokens > 0) {
    rows.push({
      value: compactNumber(tokens),
      label: "Tokens",
      sub: activity.tokens.today > 0 ? `+${compactNumber(activity.tokens.today)} today` : `${compactNumber(tokens)} reported`,
    });
  }
  rows.push({ value: compactNumber(stats.totalActions), label: stats.totalActions === 1 ? "Action" : "Actions", sub: `${n(stats.activeDays)} active ${stats.activeDays === 1 ? "day" : "days"}` });
  rows.push({ value: n(stats.activeAgents), label: stats.activeAgents === 1 ? "Agent" : "Agents" });
  if (tokens === 0 || maxCount === 4) {
    if (stats.completedTasks > 0) rows.push({ value: n(stats.completedTasks), label: stats.completedTasks === 1 ? "Task done" : "Tasks done" });
    else rows.push({ value: n(stats.activeDays), label: stats.activeDays === 1 ? "Active day" : "Active days" });
  }
  return rows.slice(0, maxCount);
}

function renderStatRow(p: CardPalette, stats: { value: string; label: string; sub?: string }[], opts: { x: number; y: number; w: number; h: number; gap: number; valueMax: number; showSub?: boolean; tileCard?: boolean; eyebrow?: string }): string {
  const { x, y, w, h, gap, valueMax, showSub, tileCard, eyebrow } = opts;
  const count = stats.length;
  const tileW = (w - gap * (count - 1)) / count;
  const headerSvg = eyebrow ? `<text x="${x}" y="${y - 14}" font-size="11" font-weight="600" letter-spacing="1.4" fill="${p.subtle}">${escapeXml(eyebrow)}</text>` : "";
  const tiles = stats.map((stat, i) => {
    const tx = x + i * (tileW + gap);
    const maxW = tileCard ? tileW - 36 : tileW - 10;
    const valSize = Math.min(valueMax, maxW / Math.max(1, textUnits(stat.value)));
    const tickColor = i === 0 ? p.accent : p.line;
    const valY = tileCard ? y + 26 + valSize * 0.85 : y + 24 + valSize * 0.80;
    const labelY = valY + (showSub && stat.sub ? 26 : 28);
    return `<g>
${tileCard
      ? `<rect x="${tx}" y="${y}" width="${tileW}" height="${h}" rx="14" fill="${p.panel}" stroke="${p.hairline}"/><rect x="${tx + 18}" y="${y}" width="36" height="2" fill="${tickColor}"/>`
      : `<rect x="${tx}" y="${y}" width="${tileW}" height="1" fill="${p.line}"/><rect x="${tx}" y="${y - 1}" width="40" height="2.5" fill="${tickColor}"/>`}
<text x="${tileCard ? tx + 18 : tx}" y="${valY}" font-size="${valSize.toFixed(1)}" font-weight="600" fill="${i === 0 ? p.ink : p.ink}">${escapeXml(stat.value)}</text>
<text x="${tileCard ? tx + 18 : tx}" y="${labelY}" font-size="${tileCard ? 16 : 16}" fill="${p.muted}">${escapeXml(stat.label)}</text>
${showSub && stat.sub ? `<text x="${tileCard ? tx + 18 : tx}" y="${labelY + 21}" font-size="13" fill="${i === 0 ? p.accent : p.subtle}">${escapeXml(stat.sub)}</text>` : ""}
</g>`;
  }).join("");
  return headerSvg + tiles;
}

function renderMixBar(p: CardPalette, activity: PublicActivity, opts: { x: number; y: number; w: number; h: number; barH?: number; showHeader?: boolean; legendCols?: number }): string {
  const mix = mixData(activity);
  if (!mix) return "";
  const { x, y, w, h, barH = 14, showHeader = true, legendCols = 4 } = opts;
  const total = Math.max(1, mix.segments.reduce((sum, s) => sum + s.value, 0));
  const pad = 22;
  const innerW = w - pad * 2;
  const barY = showHeader ? y + 54 : y + 18;
  let cursor = x + pad;
  const segSvg = mix.segments.map((seg, i) => {
    const segW = i === mix.segments.length - 1
      ? Math.max(4, x + pad + innerW - cursor)
      : Math.max(6, (seg.value / total) * innerW - 3);
    const out = `<rect x="${cursor.toFixed(1)}" y="${barY}" width="${segW.toFixed(1)}" height="${barH}" rx="4" fill="${p.accent}" fill-opacity="${seg.opacity}"/>`;
    cursor += segW + 3;
    return out;
  }).join("");

  const cols = Math.min(legendCols, mix.segments.length);
  const colW = innerW / cols;
  const legendY = barY + barH + 22;
  const useTightRow = cols === 4 && mix.segments.length <= 4;
  let flowX = x + pad;
  const totalLabelUnits = mix.segments.reduce((sum, seg) => sum + textUnits(`${seg.label} ${pct(seg.value, total)}`) * 13.5 + 16, 0);
  const extraGap = useTightRow && mix.segments.length > 1 ? Math.max(10, (innerW - totalLabelUnits) / (mix.segments.length - 1)) : 0;
  const legendSvg = mix.segments.map((seg, i) => {
    if (useTightRow) {
      const lx = flowX;
      const ly = legendY;
      const text = `${seg.label} ${pct(seg.value, total)}`;
      flowX += Math.round(textUnits(text) * 13.5 + 16 + extraGap);
      return `<rect x="${lx}" y="${ly - 9}" width="10" height="10" rx="2.5" fill="${p.accent}" fill-opacity="${seg.opacity}"/>
<text x="${lx + 16}" y="${ly}" font-size="13.5" fill="${p.muted}">${escapeXml(seg.label)} <tspan font-weight="600" fill="${p.ink}">${escapeXml(pct(seg.value, total))}</tspan></text>`;
    }
    const row = Math.floor(i / cols);
    const col = i % cols;
    const lx = x + pad + col * colW;
    const ly = legendY + row * 28;
    return `<rect x="${lx}" y="${ly - 9}" width="10" height="10" rx="2.5" fill="${p.accent}" fill-opacity="${seg.opacity}"/>
<text x="${lx + 16}" y="${ly}" font-size="14" fill="${p.muted}">${escapeXml(seg.label)} <tspan font-weight="600" fill="${p.ink}">${escapeXml(pct(seg.value, total))}</tspan></text>`;
  }).join("");

  return `<g>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${p.panel}" stroke="${p.hairline}"/>
${showHeader ? `<text x="${x + pad}" y="${y + 30}" font-size="11.5" font-weight="600" letter-spacing="1.4" fill="${p.subtle}">${escapeXml(mix.eyebrow)}</text>
<text x="${x + w - pad}" y="${y + 30}" font-size="11.5" font-weight="600" letter-spacing="1.2" fill="${p.muted}" text-anchor="end">${escapeXml(mix.totalLabel)}</text>` : ""}
<rect x="${x + pad}" y="${barY}" width="${innerW}" height="${barH}" rx="4" fill="${p.tile}"/>
${segSvg}
${legendSvg}
</g>`;
}

function renderHeatmapPanel(p: CardPalette, activity: PublicActivity, opts: { x: number; y: number; w: number; h: number; streakCount: 2 | 3; eyebrow?: string }): string {
  const { x, y, w, h, streakCount, eyebrow = "03 // SHIPPING RHYTHM" } = opts;
  const pad = 26;
  const n = (v: number) => v.toLocaleString("en-US");
  const streaks = computeStreaks(activity.daily || []);
  const facts = [
    { icon: ICONS.flame, value: `${n(streaks.current)} ${streaks.current === 1 ? "day" : "days"}`, label: "Current streak", hot: streaks.current > 0 },
    { icon: ICONS.trophy, value: streaks.best ? `${n(streaks.best.count)} ${streaks.best.count === 1 ? "action" : "actions"}` : "None yet", label: streaks.best ? `Best · ${fmtDate(streaks.best.date)}` : "Best day", hot: false },
    ...(streakCount === 3 ? [{ icon: ICONS.zap, value: `${n(streaks.longest)} ${streaks.longest === 1 ? "day" : "days"}`, label: "Longest streak", hot: false }] : []),
  ];

  const factGap = 12;
  const factW = (w - pad * 2 - factGap * (facts.length - 1)) / facts.length;
  const factY = y + 66;
  const factH = 66;
  const factsSvg = facts.map((fact, idx) => {
    const fx = x + pad + idx * (factW + factGap);
    return `<rect x="${fx}" y="${factY}" width="${factW}" height="${factH}" rx="10" fill="${p.tile}" stroke="${p.hairline}"/>
<rect x="${fx + 12}" y="${factY + 14}" width="38" height="38" rx="9" fill="${fact.hot ? p.accentSoft : "none"}" stroke="${fact.hot ? p.accent : p.line}" stroke-opacity="${fact.hot ? 0.45 : 1}"/>
<g transform="translate(${fx + 21} ${factY + 23}) scale(0.8333)" fill="none" stroke="${fact.hot ? p.accent : p.muted}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${fact.icon}</g>
<text x="${fx + 62}" y="${factY + 30}" font-size="18" font-weight="600">${escapeXml(clip(fact.value, (factW - 74) / 10))}</text>
<text x="${fx + 62}" y="${factY + 50}" font-size="13.5" fill="${p.muted}">${escapeXml(clip(fact.label, (factW - 74) / 7.8))}</text>`;
  }).join("");

  // Fit 12 columns × 7 rows inside remaining height & width.
  const gridTop = factY + factH + 24;
  const gridBottom = y + h - 42;
  const availW = w - pad * 2;
  const availH = Math.max(120, gridBottom - gridTop);
  const gap = 6;
  const maxCellW = (availW - gap * 11) / 12;
  const maxCellH = (availH - gap * 6) / 7;
  const cell = Math.max(16, Math.floor(Math.min(maxCellW, maxCellH)));
  const pitch = cell + gap;
  const gridW = 12 * pitch - gap;
  const gridH = 7 * pitch - gap;
  const gridX = x + pad + (availW - gridW) / 2;
  const gridY = gridTop + (availH - gridH) / 2;

  const daily = activity.daily || [];
  const paddedDaily = daily.length >= 84
    ? daily.slice(-84)
    : [...Array.from({ length: 84 - daily.length }, () => ({ date: "", count: 0 })), ...daily];
  const maximum = Math.max(1, ...paddedDaily.map(d => d.count));
  const opacity = p.theme === "light" ? [0, 0.24, 0.46, 0.72, 1] : [0, 0.28, 0.50, 0.75, 1];
  const cells = paddedDaily.map((day, i) => {
    const level = day.count > 0 ? Math.min(4, Math.max(1, Math.ceil(Math.sqrt(day.count / maximum) * 4))) : 0;
    const cx = gridX + Math.floor(i / 7) * pitch;
    const cy = gridY + (i % 7) * pitch;
    const r = Math.min(8, Math.max(4, Math.round(cell * 0.2)));
    return `<rect x="${cx}" y="${cy}" width="${cell}" height="${cell}" rx="${r}" fill="${p.tile}" stroke="${p.hairline}"/>${level ? `<rect x="${cx}" y="${cy}" width="${cell}" height="${cell}" rx="${r}" fill="${p.accent}" fill-opacity="${opacity[level]}"/>` : ""}`;
  }).join("");

  const legendX = x + w - pad;
  const footY = y + h - 18;
  const swatchStart = legendX - 44 - 66;
  const legendSwatches = [0, 1, 2, 3, 4].map((lvl, idx) => {
    const lx = swatchStart + idx * 14;
    return `<rect x="${lx}" y="${footY - 9}" width="10" height="10" rx="2.5" fill="${lvl === 0 ? p.tile : p.accent}" fill-opacity="${lvl === 0 ? 1 : opacity[lvl]}" stroke="${p.hairline}"/>`;
  }).join("");

  return `<g>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="16" fill="${p.panel}" stroke="${p.hairline}"/>
<text x="${x + pad}" y="${y + 38}" font-size="12" font-weight="600" letter-spacing="1.4" fill="${p.subtle}">${escapeXml(eyebrow)}</text>
<text x="${x + w - pad}" y="${y + 38}" font-size="13" fill="${p.muted}" text-anchor="end">Last 12 weeks · UTC</text>
${factsSvg}
${cells}
<text x="${x + pad}" y="${footY}" font-size="11.5" font-weight="600" letter-spacing="1.1" fill="${p.subtle}">12 WEEKS AGO</text>
<text x="${swatchStart - 10}" y="${footY}" font-size="11" font-weight="600" letter-spacing="0.8" fill="${p.subtle}" text-anchor="end">LESS</text>
${legendSwatches}
<text x="${legendX}" y="${footY}" font-size="11" font-weight="600" letter-spacing="0.8" fill="${p.subtle}" text-anchor="end">MORE</text>
</g>`;
}

function renderCrewCompact(p: CardPalette, activity: PublicActivity, opts: { x: number; y: number; maxW: number }): string {
  const { x, y, maxW } = opts;
  const n = (v: number) => v.toLocaleString("en-US");
  const known = activity.agents.filter(item => item.product !== "other");
  const marks = known.map(item => ({ item, mark: brandMark(item.product) })).filter(entry => entry.mark).slice(0, 5);
  const rest = activity.agents.reduce((sum, item) => sum + item.agents, 0) - marks.reduce((sum, entry) => sum + entry.item.agents, 0);
  const tiles = [
    ...marks.map(({ mark }) => `<image href="${mark!.uri}" width="24" height="24"${mark!.mono && p.invertMono ? ` filter="url(#invert)"` : ""}/>`),
    ...(rest > 0 && !marks.length
      ? [`<g transform="translate(0 0)" fill="none" stroke="${p.muted}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS.bot}</g>`]
      : rest > 0 ? [`<text x="12" y="17" font-size="${rest > 99 ? 12 : 14}" font-weight="600" fill="${p.muted}" text-anchor="middle">+${n(rest)}</text>`] : []),
  ];
  if (!tiles.length) return "";
  const tileSvg = tiles.map((content, index) =>
    `<g transform="translate(${x + index * 50} ${y})"><rect width="42" height="42" rx="11" fill="${p.panel}" stroke="${p.line}"/><g transform="translate(9 9)">${content}</g></g>`
  ).join("");
  const labelX = x + tiles.length * 50 + 10;
  const label = crewLabel(marks.map(entry => entry.item.label), rest, (maxW - (tiles.length * 50 + 10)) / 9);
  return `${tileSvg}${label ? `<text x="${labelX}" y="${y + 27}" font-size="16" fill="${p.muted}">${escapeXml(label)}</text>` : ""}`;
}

function renderFleetBars(p: CardPalette, activity: PublicActivity, opts: { x: number; y: number; w: number; h: number; maxRows: number; eyebrow?: string }): string {
  const { x, y, w, h, maxRows, eyebrow = "04 // AGENT FLEET" } = opts;
  const pad = 22;
  const n = (v: number) => v.toLocaleString("en-US");
  const known = activity.agents.filter(item => item.product !== "other").slice().sort((a, b) => b.actions - a.actions);
  const shown = known.slice(0, maxRows);
  const totalAgents = activity.agents.reduce((sum, item) => sum + item.agents, 0);
  const hiddenAgents = totalAgents - shown.reduce((sum, item) => sum + item.agents, 0);
  const maxVal = Math.max(1, ...shown.map(item => item.actions));
  const rowStartY = y + 54;
  const rowStep = Math.min(54, Math.floor((h - 74) / Math.max(1, shown.length + (hiddenAgents > 0 ? 0.6 : 0))));
  const barX = x + pad + 190;
  const barW = Math.max(80, w - pad * 2 - 270);

  const rowsSvg = shown.map((item, idx) => {
    const ry = rowStartY + idx * rowStep;
    const mark = brandMark(item.product);
    const fillW = Math.max(10, (item.actions / maxVal) * barW);
    return `<g>
<rect x="${x + pad}" y="${ry}" width="32" height="32" rx="8" fill="${p.tile}" stroke="${p.line}"/>
${mark ? `<image href="${mark.uri}" x="${x + pad + 6}" y="${ry + 6}" width="20" height="20"${mark.mono && p.invertMono ? ` filter="url(#invert)"` : ""}/>` : `<g transform="translate(${x + pad + 6} ${ry + 6}) scale(0.83)" fill="none" stroke="${p.muted}" stroke-width="2">${ICONS.bot}</g>`}
<text x="${x + pad + 44}" y="${ry + 21}" font-size="16" font-weight="600">${escapeXml(clip(item.label, 14))}</text>
<rect x="${barX}" y="${ry + 11}" width="${barW}" height="10" rx="5" fill="${p.tile}"/>
<rect x="${barX}" y="${ry + 11}" width="${fillW.toFixed(1)}" height="10" rx="5" fill="${p.accent}" fill-opacity="${(1 - idx * 0.16).toFixed(2)}"/>
<text x="${x + w - pad}" y="${ry + 21}" font-size="15" font-weight="600" fill="${p.muted}" text-anchor="end">${escapeXml(compactNumber(item.actions))}</text>
</g>`;
  }).join("");

  const extraSvg = hiddenAgents > 0
    ? `<text x="${x + pad}" y="${y + h - 18}" font-size="13.5" fill="${p.subtle}">+${n(hiddenAgents)} additional connected ${hiddenAgents === 1 ? "agent" : "agents"}</text>`
    : "";

  return `<g>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${p.panel}" stroke="${p.hairline}"/>
<text x="${x + pad}" y="${y + 30}" font-size="11.5" font-weight="600" letter-spacing="1.4" fill="${p.subtle}">${escapeXml(eyebrow)}</text>
<text x="${x + w - pad}" y="${y + 30}" font-size="11.5" font-weight="600" letter-spacing="1.2" fill="${p.muted}" text-anchor="end">${n(totalAgents)} ${totalAgents === 1 ? "AGENT" : "AGENTS"}</text>
${rowsSvg || `<text x="${x + pad}" y="${y + 72}" font-size="15" fill="${p.muted}">No connected agent activity yet.</text>`}
${extraSvg}
</g>`;
}

function renderLandscape(spec: ShowcaseCardFormatSpec, p: CardPalette, activity: PublicActivity, host: string, photoData: string | null): string {
  const { width: W, height: H } = spec;
  const padX = 56;
  const topY = 48;
  const header = renderBrandHeader(p, activity, { x: padX, y: topY, w: W - padX * 2, host });
  const idBlock = renderIdentity(p, activity, {
    x: padX, y: 126, maxW: 540, photoData, nameMax: 54, bioLines: 2, bioSize: 19, avatarSize: 76, clipId: "avatar-land",
  });
  const stats = buildHeroStats(activity, 3);
  const statsSvg = renderStatRow(p, stats, {
    x: padX, y: 344, w: 548, h: 112, gap: 22, valueMax: 46, showSub: true, tileCard: false, eyebrow: "01 // OUTPUT",
  });
  const hasMix = Boolean(mixData(activity));
  const mixSvg = hasMix ? renderMixBar(p, activity, { x: padX, y: 466, w: 548, h: 74, barH: 10, showHeader: false, legendCols: 4 }) : "";
  const crewSvg = renderCrewCompact(p, activity, { x: padX, y: hasMix ? H - 78 : H - 96, maxW: 556 });
  const heatSvg = renderHeatmapPanel(p, activity, { x: 644, y: 122, w: W - 644 - padX, h: H - 122 - 48, streakCount: 2 });
  return renderShell(spec, p, activity, header + idBlock.svg + statsSvg + mixSvg + crewSvg + heatSvg);
}

function renderWidescreen(spec: ShowcaseCardFormatSpec, p: CardPalette, activity: PublicActivity, host: string, photoData: string | null): string {
  const { width: W, height: H } = spec;
  const padX = 72;
  const header = renderBrandHeader(p, activity, { x: padX, y: 58, w: W - padX * 2, host });
  const leftW = 816;
  const idBlock = renderIdentity(p, activity, {
    x: padX, y: 150, maxW: leftW, photoData, nameMax: 66, bioLines: 2, bioSize: 22, avatarSize: 92, clipId: "avatar-wide",
  });
  const stats = buildHeroStats(activity, 4);
  const statsSvg = renderStatRow(p, stats, {
    x: padX, y: 368, w: leftW, h: 132, gap: 18, valueMax: 46, showSub: true, tileCard: true, eyebrow: "01 // OUTPUT",
  });
  const mixSvg = renderMixBar(p, activity, { x: padX, y: 522, w: leftW, h: 118, barH: 14, legendCols: 4 });
  const fleetSvg = renderFleetBars(p, activity, { x: padX, y: 662, w: leftW, h: 180, maxRows: 2 });
  const rightX = padX + leftW + 32;
  const rightW = W - rightX - padX;
  const heatSvg = renderHeatmapPanel(p, activity, { x: rightX, y: 150, w: rightW, h: 692, streakCount: 3 });
  return renderShell(spec, p, activity, header + idBlock.svg + statsSvg + mixSvg + fleetSvg + heatSvg);
}

function renderSquare(spec: ShowcaseCardFormatSpec, p: CardPalette, activity: PublicActivity, host: string, photoData: string | null): string {
  const { width: W, height: H } = spec;
  const padX = 58;
  const innerW = W - padX * 2;
  const header = renderBrandHeader(p, activity, { x: padX, y: 48, w: innerW, host, compact: true });
  const idBlock = renderIdentity(p, activity, {
    x: padX, y: 114, maxW: innerW, photoData, nameMax: 56, bioLines: 2, bioSize: 19, avatarSize: 78, clipId: "avatar-sq",
  });
  const statsY = Math.max(298, 114 + Math.round(idBlock.height) + 46);
  const stats = buildHeroStats(activity, 4);
  const statsSvg = renderStatRow(p, stats, {
    x: padX, y: statsY, w: innerW, h: 116, gap: 16, valueMax: 42, showSub: true, tileCard: true, eyebrow: "01 // OUTPUT",
  });
  const heatY = statsY + 136;
  const bottomH = 176;
  const bottomY = H - bottomH - 64;
  const heatH = Math.max(280, bottomY - heatY - 20);
  const heatSvg = renderHeatmapPanel(p, activity, { x: padX, y: heatY, w: innerW, h: heatH, streakCount: 3 });
  const hasMix = Boolean(mixData(activity));
  const mixSvg = hasMix ? renderMixBar(p, activity, { x: padX, y: bottomY, w: (innerW - 20) / 2, h: bottomH, barH: 14, legendCols: 2 }) : "";
  const fleetSvg = renderFleetBars(p, activity, {
    x: hasMix ? padX + (innerW - 20) / 2 + 20 : padX,
    y: bottomY,
    w: hasMix ? (innerW - 20) / 2 : innerW,
    h: bottomH,
    maxRows: 2,
  });
  const foot = host
    ? `<text x="${padX}" y="${H - 32}" font-size="13.5" font-weight="600" letter-spacing="1.0" fill="${p.subtle}">EDITH TELEMETRY</text><text x="${W - padX}" y="${H - 32}" font-size="15" fill="${p.muted}" text-anchor="end">${escapeXml(clip(`${host}/u/${activity.profile.slug}`, 42))}</text>`
    : `<text x="${W / 2}" y="${H - 32}" font-size="13.5" fill="${p.subtle}" text-anchor="middle">@${escapeXml(activity.profile.slug)} · EDITH TELEMETRY</text>`;
  return renderShell(spec, p, activity, header + idBlock.svg + statsSvg + heatSvg + mixSvg + fleetSvg + foot);
}

function renderPortrait(spec: ShowcaseCardFormatSpec, p: CardPalette, activity: PublicActivity, host: string, photoData: string | null): string {
  const { width: W, height: H } = spec;
  const padX = 60;
  const innerW = W - padX * 2;
  const header = renderBrandHeader(p, activity, { x: padX, y: 54, w: innerW, host, compact: true });
  const idBlock = renderIdentity(p, activity, {
    x: padX, y: 132, maxW: innerW, photoData, nameMax: 64, bioLines: 2, bioSize: 21, avatarSize: 90, clipId: "avatar-port",
  });
  const statsY = Math.max(336, 132 + Math.round(idBlock.height) + 50);
  const stats = buildHeroStats(activity, 4);
  const statsSvg = renderStatRow(p, stats, {
    x: padX, y: statsY, w: innerW, h: 128, gap: 16, valueMax: 44, showSub: true, tileCard: true, eyebrow: "01 // OUTPUT",
  });
  const mixY = statsY + 150;
  const mixSvg = renderMixBar(p, activity, { x: padX, y: mixY, w: innerW, h: 122, barH: 16, legendCols: 4 });
  const fleetH = 206;
  const fleetY = H - fleetH - 72;
  const heatY = mixY + 144;
  const heatH = Math.max(320, fleetY - heatY - 22);
  const heatSvg = renderHeatmapPanel(p, activity, { x: padX, y: heatY, w: innerW, h: heatH, streakCount: 3 });
  const fleetSvg = renderFleetBars(p, activity, { x: padX, y: fleetY, w: innerW, h: fleetH, maxRows: 3 });
  const foot = `<text x="${padX}" y="${H - 40}" font-size="13.5" font-weight="600" letter-spacing="1.2" fill="${p.subtle}">EDITH // AGENT LEDGER</text><text x="${W - padX}" y="${H - 40}" font-size="15" fill="${p.muted}" text-anchor="end">${escapeXml(clip(host ? `${host}/u/${activity.profile.slug}` : `@${activity.profile.slug}`, 42))}</text>`;
  return renderShell(spec, p, activity, header + idBlock.svg + statsSvg + mixSvg + heatSvg + fleetSvg + foot);
}

function renderVertical(spec: ShowcaseCardFormatSpec, p: CardPalette, activity: PublicActivity, host: string, photoData: string | null): string {
  const { width: W, height: H } = spec;
  // Respect TikTok & IG Story UI safe zones: top 220px, bottom 280px.
  const padX = 64;
  const innerW = W - padX * 2;
  const frame = { x: 28, y: 184, w: W - 56, h: H - 184 - 244 };
  const header = renderBrandHeader(p, activity, { x: padX, y: 222, w: innerW, host, compact: true });
  const idBlock = renderIdentity(p, activity, {
    x: padX, y: 294, maxW: innerW, photoData, nameMax: 72, bioLines: 2, bioSize: 23, avatarSize: 120, clipId: "avatar-vert", centered: true,
  });
  const statsY = Math.max(544, 294 + Math.round(idBlock.height) + 52);
  const stats = buildHeroStats(activity, 3);
  const statsSvg = renderStatRow(p, stats, {
    x: padX, y: statsY, w: innerW, h: 142, gap: 18, valueMax: 52, showSub: true, tileCard: true, eyebrow: "01 // OUTPUT",
  });
  const mixY = statsY + 168;
  const mixSvg = renderMixBar(p, activity, { x: padX, y: mixY, w: innerW, h: 140, barH: 18, legendCols: 2 });
  const footY = H - 284;
  const fleetH = 228;
  const fleetY = footY - 46 - fleetH;
  const heatY = mixY + 164;
  const heatH = Math.max(360, fleetY - heatY - 24);
  const heatSvg = renderHeatmapPanel(p, activity, { x: padX, y: heatY, w: innerW, h: heatH, streakCount: 3 });
  const fleetSvg = renderFleetBars(p, activity, { x: padX, y: fleetY, w: innerW, h: fleetH, maxRows: 3 });
  const footText = host ? `${host}/u/${activity.profile.slug}` : `@${activity.profile.slug} · edith`;
  const pillW = Math.min(innerW, Math.max(320, textUnits(footText) * 11 + 56));
  const foot = `<rect x="${(W - pillW) / 2}" y="${footY - 28}" width="${pillW}" height="42" rx="21" fill="${p.tile}" stroke="${p.line}"/>
<text x="${W / 2}" y="${footY - 1}" font-size="18" font-weight="600" fill="${p.ink}" text-anchor="middle">${escapeXml(clip(footText, 40))}</text>`;
  return renderShell(spec, p, activity, header + idBlock.svg + statsSvg + mixSvg + heatSvg + fleetSvg + foot, frame);
}

export interface RenderShowcaseCardOptions {
  origin?: string;
  photo?: Uint8Array | null;
  format?: ShowcaseCardFormat;
  theme?: ShowcaseCardTheme;
}

export function renderShowcaseCard(activity: PublicActivity, options: RenderShowcaseCardOptions = {}): string {
  const format: ShowcaseCardFormat = options.format && Object.hasOwn(SHOWCASE_CARD_FORMATS, options.format) ? options.format : "og";
  const theme: ShowcaseCardTheme = options.theme === "light" ? "light" : "dark";
  const spec = SHOWCASE_CARD_FORMATS[format];
  const palette = paletteFor(theme);
  let host = "";
  try { host = options.origin ? new URL(options.origin).host : ""; } catch { /* omit host */ }
  const photoData = options.photo?.length ? `data:image/png;base64,${Buffer.from(options.photo).toString("base64")}` : null;

  switch (format) {
    case "x": return renderWidescreen(spec, palette, activity, host, photoData);
    case "ig-square": return renderSquare(spec, palette, activity, host, photoData);
    case "ig-post": return renderPortrait(spec, palette, activity, host, photoData);
    case "tiktok": return renderVertical(spec, palette, activity, host, photoData);
    case "linkedin":
    case "og":
    default: return renderLandscape(spec, palette, activity, host, photoData);
  }
}

export async function renderShowcasePng(activity: PublicActivity, options: RenderShowcaseCardOptions = {}): Promise<Buffer> {
  const svg = renderShowcaseCard(activity, options);
  const image = await renderAsync(svg, {
    font: { loadSystemFonts: false, fontDirs: [CARD_FONTS], defaultFontFamily: "Inter Variable Display" },
  });
  return image.asPng();
}
