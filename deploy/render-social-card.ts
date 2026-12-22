// Static flagship social card (1200x630) built from local brand assets,
// design tokens, and static Inter cuts so Resvg renders exact weights.
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { designColor as color } from "../gateway/src/design-tokens";

const root = resolve(import.meta.dir, "..");
const paper = color("paper");
const ink = color("ink");
const muted = color("muted");
const accent = color("accent");
const cardFonts = resolve(root, "gateway/assets/card-fonts");
const fontFamily = "Inter Variable Display, Inter, Arial, sans-serif";
const hostname = new URL(process.env.ENGRAM_PUBLIC_URL || "https://engram.ani.computer").hostname;

const markSvg = readFileSync(resolve(root, "web/brand/engram-mark.svg"), "utf8");
const markPath = markSvg.match(/<path\b[^>]*\bd="([^"]+)"/i)?.[1];
if (!markPath) throw new Error("web/brand/engram-mark.svg missing path d");

function loadBrandUri(filename: string, mono = false): string {
  let raw = readFileSync(resolve(root, "web/vendor/brands", filename), "utf8");
  if (mono) {
    raw = raw.replaceAll('fill="currentColor"', 'fill="#f0f4f2"').replaceAll('stroke="currentColor"', 'stroke="#f0f4f2"');
  }
  return `data:image/svg+xml;base64,${Buffer.from(raw, "utf8").toString("base64")}`;
}

const brandChips: Array<{ name: string; uri: string }> = [
  { name: "Claude Code", uri: loadBrandUri("claude.svg") },
  { name: "Codex", uri: loadBrandUri("codex.svg") },
  { name: "Cursor", uri: loadBrandUri("cursor.svg", true) },
  { name: "ChatGPT", uri: loadBrandUri("openai.svg", true) },
  { name: "Gemini CLI", uri: loadBrandUri("gemini.svg") },
  { name: "OpenClaw", uri: loadBrandUri("openclaw.svg") },
];

const dotPattern = `<pattern id="og-dots" width="24" height="24" patternUnits="userSpaceOnUse">
  <circle cx="2" cy="2" r="1.05" fill="#ededed" fill-opacity="0.06"/>
</pattern>`;

const cross = (cx: number, cy: number) =>
  `<g stroke="#ededed" stroke-opacity="0.22" stroke-width="1"><line x1="${cx - 6}" y1="${cy}" x2="${cx + 6}" y2="${cy}"/><line x1="${cx}" y1="${cy - 6}" x2="${cx}" y2="${cy + 6}"/></g>`;

const chipMarkup = brandChips
  .map((chip, idx) => {
    const cx = 68 + idx * 46;
    const cy = 468;
    return `<g transform="translate(${cx} ${cy})">
  <rect width="38" height="38" rx="10" fill="#161c1a" stroke="#ededed" stroke-opacity="0.14"/>
  <image href="${chip.uri}" x="8" y="8" width="22" height="22" preserveAspectRatio="xMidYMid meet"/>
</g>`;
  })
  .join("\n");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<title>Edith — Your agents forget. Edith remembers.</title>
<defs>
  ${dotPattern}
  <radialGradient id="og-glow-tr" cx="80%" cy="22%" r="55%">
    <stop offset="0%" stop-color="${accent}" stop-opacity="0.17"/>
    <stop offset="60%" stop-color="#183f2e" stop-opacity="0.09"/>
    <stop offset="100%" stop-color="${paper}" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="og-glow-bl" cx="12%" cy="92%" r="48%">
    <stop offset="0%" stop-color="#1c4a36" stop-opacity="0.20"/>
    <stop offset="100%" stop-color="${paper}" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="og-mark-bg" x1="0" y1="0" x2="42" y2="42" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#1A402E"/>
    <stop offset="0.5" stop-color="#132B23"/>
    <stop offset="1" stop-color="#0E1313"/>
  </linearGradient>
  <linearGradient id="og-mark-rim" x1="0" y1="0" x2="42" y2="42" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#3F7A5E"/>
    <stop offset="1" stop-color="#1E2A26"/>
  </linearGradient>
  <linearGradient id="og-card-bg" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#181e1c"/>
    <stop offset="1" stop-color="#121615"/>
  </linearGradient>
</defs>

<rect width="1200" height="630" fill="#0f1312"/>
<rect width="1200" height="630" fill="url(#og-dots)"/>
<rect width="1200" height="630" fill="url(#og-glow-tr)"/>
<rect width="1200" height="630" fill="url(#og-glow-bl)"/>

<!-- Outer editorial frame + corner crosshairs -->
<rect x="28" y="28" width="1144" height="574" rx="22" fill="none" stroke="#ededed" stroke-opacity="0.09"/>
${cross(28, 28)}
${cross(1172, 28)}
${cross(28, 602)}
${cross(1172, 602)}

<g font-family="${fontFamily}">
  <!-- Left column: brand lockup -->
  <g transform="translate(68 68)">
    <rect width="42" height="42" rx="11" fill="url(#og-mark-bg)" stroke="url(#og-mark-rim)" stroke-width="1.25"/>
    <g transform="scale(0.65625)"><path d="${markPath}" fill="#F6F8F7" fill-rule="evenodd"/></g>
    <text x="56" y="30" fill="#f3f6f4" font-size="28" font-weight="600">edith</text>
    <text x="136" y="28" fill="#6f7d77" font-size="12" font-weight="600" letter-spacing="1.4">// AGENT COMMAND CENTER</text>
  </g>

  <!-- Hero headline -->
  <text x="68" y="232" fill="#f2f5f3" font-size="58" font-weight="600">Your agents forget.</text>
  <text x="68" y="302" fill="${accent}" font-size="58" font-weight="600">Edith remembers.</text>

  <!-- Subheadline -->
  <text x="68" y="356" fill="#9ca8a3" font-size="20" font-weight="400">Scoped shared memory, live Workboard, and instant remote</text>
  <text x="68" y="386" fill="#9ca8a3" font-size="20" font-weight="400">approvals with voice steering across your Mac and phone.</text>

  <!-- Ecosystem brand chips -->
  <text x="68" y="450" fill="#6f7d77" font-size="11" font-weight="600" letter-spacing="1.3">WORKS ACROSS 22 AGENTS</text>
  ${chipMarkup}
  <rect x="348" y="468" width="94" height="38" rx="10" fill="#161c1a" stroke="#ededed" stroke-opacity="0.12"/>
  <text x="395" y="492" fill="#9ca8a3" font-size="13" font-weight="600" text-anchor="middle">+ 16 more</text>

  <!-- Footer URL -->
  <text x="68" y="564" fill="#7c8984" font-size="16" font-weight="400">${Bun.escapeHTML(hostname)}<tspan dx="12" fill="#4f5b56">·</tspan><tspan dx="12" font-size="15">MIT self-hostable</tspan></text>

  <!-- Right column: sculpted product preview cards -->
  <!-- Card 1: Remote Approval HUD -->
  <g transform="translate(658 84)">
    <rect width="474" height="252" rx="18" fill="url(#og-card-bg)" stroke="#ededed" stroke-opacity="0.14"/>
    <rect x="1" y="1" width="472" height="250" rx="17" fill="none" stroke="${accent}" stroke-opacity="0.10"/>

    <text x="24" y="34" fill="#6f7d77" font-size="11" font-weight="600" letter-spacing="1.3">REMOTE APPROVAL · MAC &amp; PHONE</text>

    <rect x="382" y="18" width="68" height="24" rx="12" fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-opacity="0.48"/>
    <circle cx="397" cy="30" r="3.5" fill="${accent}"/>
    <text x="408" y="34" fill="${accent}" font-size="11" font-weight="600" letter-spacing="0.9">LIVE</text>

    <!-- Agent identity row -->
    <rect x="24" y="56" width="38" height="38" rx="10" fill="#101514" stroke="#ededed" stroke-opacity="0.12"/>
    <image href="${brandChips[0].uri}" x="32" y="64" width="22" height="22" preserveAspectRatio="xMidYMid meet"/>
    <text x="74" y="73" fill="${ink}" font-size="16" font-weight="600">Claude Code</text>
    <text x="174" y="73" fill="#6f7d77" font-size="14" font-weight="400">·</text>
    <text x="186" y="73" fill="${accent}" font-size="14" font-weight="600">billing</text>
    <text x="74" y="92" fill="${muted}" font-size="13" font-weight="400">Permission request · SHA-256 bound</text>

    <!-- Command well -->
    <rect x="24" y="112" width="426" height="58" rx="12" fill="#0b0e0d" stroke="#ededed" stroke-opacity="0.10"/>
    <text x="40" y="137" fill="${accent}" font-size="14" font-weight="600">$</text>
    <text x="56" y="137" fill="#e6ece9" font-size="14" font-weight="400">bun test test/billing.test.ts</text>
    <text x="40" y="157" fill="#6f7d77" font-size="12" font-weight="400">cwd: ~/repos/billing · expires in 1m 48s</text>

    <!-- Action row -->
    <rect x="24" y="188" width="136" height="40" rx="10" fill="${accent}"/>
    <text x="92" y="213" fill="#0c2017" font-size="14" font-weight="600" text-anchor="middle">Approve once</text>

    <rect x="170" y="188" width="84" height="40" rx="10" fill="#1e2623" stroke="#ededed" stroke-opacity="0.14"/>
    <text x="212" y="213" fill="#e6ece9" font-size="14" font-weight="600" text-anchor="middle">Deny</text>

    <rect x="264" y="188" width="186" height="40" rx="10" fill="#13221c" stroke="${accent}" stroke-opacity="0.35"/>
    <!-- Mic icon -->
    <g transform="translate(282 199)" fill="none" stroke="${accent}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="5" y="1" width="6" height="9" rx="3"/>
      <path d="M2 8a6 6 0 0 0 12 0"/>
      <line x1="8" y1="14" x2="8" y2="17"/>
    </g>
    <text x="307" y="213" fill="${accent}" font-size="13.5" font-weight="600">Voice steer</text>
    <!-- Mini waveform -->
    <g fill="${accent}">
      <rect x="394" y="204" width="2.5" height="8" rx="1.25" fill-opacity="0.65"/>
      <rect x="400" y="200" width="2.5" height="16" rx="1.25"/>
      <rect x="406" y="203" width="2.5" height="10" rx="1.25" fill-opacity="0.8"/>
      <rect x="412" y="198" width="2.5" height="20" rx="1.25"/>
      <rect x="418" y="202" width="2.5" height="12" rx="1.25" fill-opacity="0.75"/>
      <rect x="424" y="205" width="2.5" height="6" rx="1.25" fill-opacity="0.5"/>
    </g>
  </g>

  <!-- Card 2: Scoped Memory / Spheres -->
  <g transform="translate(658 358)">
    <rect width="474" height="190" rx="18" fill="url(#og-card-bg)" stroke="#ededed" stroke-opacity="0.14"/>
    <text x="24" y="34" fill="#6f7d77" font-size="11" font-weight="600" letter-spacing="1.3">SCOPED MEMORY · SPHERES &amp; WORKBOARD</text>

    <!-- Compartment pills -->
    <rect x="24" y="52" width="144" height="30" rx="15" fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-opacity="0.48"/>
    <text x="96" y="72" fill="${accent}" font-size="12.5" font-weight="600" text-anchor="middle">projects/billing</text>

    <rect x="178" y="52" width="96" height="30" rx="15" fill="#1b221f" stroke="#ededed" stroke-opacity="0.12"/>
    <text x="226" y="72" fill="#a8b4ae" font-size="12.5" font-weight="400" text-anchor="middle">work/ops</text>

    <rect x="284" y="52" width="166" height="30" rx="15" fill="#231918" stroke="#e26b64" stroke-opacity="0.35"/>
    <text x="367" y="72" fill="#f09c97" font-size="12.5" font-weight="400" text-anchor="middle">clients/acme · blocked</text>

    <!-- Recall result box -->
    <rect x="24" y="98" width="426" height="68" rx="12" fill="#0b0e0d" stroke="#ededed" stroke-opacity="0.10"/>
    <circle cx="42" cy="122" r="5" fill="${accent}"/>
    <text x="56" y="127" fill="#f2f5f3" font-size="14" font-weight="600">Codex recalled retries rule for billing</text>
    <text x="56" y="149" fill="#9ca8a3" font-size="13" font-weight="400">“Use a stable request ID.” · Handed off from Claude Code</text>
  </g>
</g>
</svg>`;

writeFileSync(resolve(root, "web/brand/engram-social.svg"), svg + "\n");
const png = new Resvg(svg, {
  font: {
    loadSystemFonts: false,
    fontDirs: [cardFonts],
    defaultFontFamily: "Inter Variable Display",
  },
}).render().asPng();
writeFileSync(resolve(root, "web/brand/engram-social.png"), png);
console.log(`Generated flagship 1200x630 social SVG and PNG (${png.byteLength} bytes).`);
