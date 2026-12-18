#!/usr/bin/env bun
/**
 * Generate a macOS squircle AppIcon.icns from web/brand/engram-mark.svg
 * for Engram.app (Dock, Finder, Notification Center banners).
 */
import { Resvg } from "@resvg/resvg-js";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const repoRoot = resolve(import.meta.dir, "..");
const outIcns = resolve(process.argv[2] || join(repoRoot, "apps/engram-menubar/.build/AppIcon.icns"));
const sourceSvg = readFileSync(join(repoRoot, "web/brand/engram-mark.svg"), "utf8");
const pathMatch = sourceSvg.match(/\bd="([^"]+)"/i);
if (!pathMatch) {
  throw new Error("web/brand/engram-mark.svg missing path d attribute");
}
const pulseD = pathMatch[1];

// Standard macOS 1024x1024 app icon grid: ~824x824 rounded squircle with transparent margin.
const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>
    <linearGradient id="bg" x1="120" y1="100" x2="904" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#19211E"/>
      <stop offset="1" stop-color="#101413"/>
    </linearGradient>
    <linearGradient id="pulse" x1="12" y1="16" x2="52" y2="48" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#8BF0C1"/>
      <stop offset="1" stop-color="#58D29D"/>
    </linearGradient>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)"/>
  <rect x="103" y="103" width="818" height="818" rx="182" stroke="#283E35" stroke-width="6"/>
  <g transform="translate(152 152) scale(11.25)">
    <path d="${pulseD}" stroke="url(#pulse)" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>
`;

const iconsetDir = mkdtempSync(join(tmpdir(), "engram-iconset-"));
const actualIconset = join(iconsetDir, "AppIcon.iconset");
mkdirSync(actualIconset, { recursive: true });
mkdirSync(dirname(outIcns), { recursive: true });

try {
  const entries: Array<[string, number]> = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ];
  for (const [filename, px] of entries) {
    const png = new Resvg(iconSvg, {
      font: { loadSystemFonts: false },
      fitTo: { mode: "width", value: px },
    }).render().asPng();
    writeFileSync(join(actualIconset, filename), png);
  }

  const proc = Bun.spawnSync(["/usr/bin/iconutil", "-c", "icns", actualIconset, "-o", outIcns], {
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`iconutil failed: ${proc.stderr.toString()}`);
  }
  const bytes = statSync(outIcns).size;
  console.log(`Generated ${outIcns} (${bytes} bytes)`);
} finally {
  rmSync(iconsetDir, { recursive: true, force: true });
}
