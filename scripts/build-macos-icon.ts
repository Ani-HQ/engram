#!/usr/bin/env bun
/**
 * Generate a macOS squircle AppIcon.icns (and optional Tahoe Assets.car)
 * from web/brand/engram-mark.svg for the menu bar app.
 * Usage: bun scripts/build-macos-icon.ts [--app-path <App> | outIcns] [--assets-dir <ResourcesDir>] [--preview-png <PreviewPath>]
 */
import { Resvg } from "@resvg/resvg-js";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";

const repoRoot = resolve(import.meta.dir, "..");
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    "app-path": { type: "string" },
    "assets-dir": { type: "string" },
    "preview-png": { type: "string" },
  },
  allowPositionals: true,
});
if (positionals.length > 1 || (positionals.length && values["app-path"] !== undefined)) {
  throw new Error("Specify either --app-path <App> or an icon output path.");
}
const output = resolve(positionals[0] ?? values["app-path"] ?? "/Applications/Edith.app");
const outIcns = positionals.length && !output.endsWith(".app")
  ? output
  : join(output, "Contents/Resources/AppIcon.icns");
const assetsDir = values["assets-dir"] ? resolve(values["assets-dir"]) : "";
const previewPng = values["preview-png"] ? resolve(values["preview-png"]) : "";
const sourceSvg = readFileSync(join(repoRoot, "web/brand/engram-mark.svg"), "utf8");
const pathMatch = sourceSvg.match(/\bd="([^"]+)"/i);
if (!pathMatch) {
  throw new Error("web/brand/engram-mark.svg missing path d attribute");
}
const markD = pathMatch[1];

// Standard macOS 1024x1024 app icon grid: 824x824 rounded squircle with transparent margin.
// Palette sampled from the approved sculptural spiral monogram reference.
const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>
    <linearGradient id="bg" x1="120" y1="100" x2="904" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#1A402E"/>
      <stop offset="0.48" stop-color="#132B23"/>
      <stop offset="1" stop-color="#0E1313"/>
    </linearGradient>
    <linearGradient id="rim" x1="100" y1="100" x2="924" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#35664F"/>
      <stop offset="1" stop-color="#1B2421"/>
    </linearGradient>
    <linearGradient id="mark" x1="32" y1="11" x2="32" y2="53" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#FFFFFF"/>
      <stop offset="1" stop-color="#EBEFED"/>
    </linearGradient>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)"/>
  <rect x="103.5" y="103.5" width="817" height="817" rx="181.5" stroke="url(#rim)" stroke-width="7"/>
  <g transform="translate(100 100) scale(12.875)">
    <path d="${markD}" transform="translate(0 0.7)" fill="#050B08" fill-opacity="0.34" fill-rule="evenodd"/>
    <path d="${markD}" fill="url(#mark)" fill-rule="evenodd"/>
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
  if (previewPng) {
    mkdirSync(dirname(previewPng), { recursive: true });
    writeFileSync(previewPng, readFileSync(join(actualIconset, "icon_512x512@2x.png")));
    console.log(`Wrote preview ${previewPng}`);
  }

  const proc = Bun.spawnSync(["/usr/bin/iconutil", "-c", "icns", actualIconset, "-o", outIcns], {
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`iconutil failed: ${proc.stderr.toString()}`);
  }
  const bytes = statSync(outIcns).size;
  if (bytes <= 0) throw new Error("Generated AppIcon.icns is empty");
  console.log(`Generated ${outIcns} (${bytes} bytes)`);

  if (assetsDir && existsSync("/usr/bin/actool")) {
    mkdirSync(assetsDir, { recursive: true });
    const xcassetsDir = join(iconsetDir, "AppIcon.xcassets");
    const appiconsetDir = join(xcassetsDir, "AppIcon.appiconset");
    mkdirSync(appiconsetDir, { recursive: true });
    const images: Array<Record<string, string>> = [];
    for (const [filename, px] of entries) {
      writeFileSync(join(appiconsetDir, filename), readFileSync(join(actualIconset, filename)));
      const is2x = filename.includes("@2x");
      const base = is2x ? px / 2 : px;
      images.push({
        filename,
        idiom: "mac",
        scale: is2x ? "2x" : "1x",
        size: `${base}x${base}`,
      });
    }
    writeFileSync(
      join(appiconsetDir, "Contents.json"),
      JSON.stringify({ images, info: { author: "xcode", version: 1 } }, null, 2),
    );
    writeFileSync(
      join(xcassetsDir, "Contents.json"),
      JSON.stringify({ info: { author: "xcode", version: 1 } }, null, 2),
    );
    const partialPlist = join(iconsetDir, "partial.plist");
    const actoolProc = Bun.spawnSync(
      [
        "/usr/bin/actool",
        "--compile",
        assetsDir,
        "--platform",
        "macosx",
        "--minimum-deployment-target",
        "14.0",
        "--app-icon",
        "AppIcon",
        "--output-partial-info-plist",
        partialPlist,
        xcassetsDir,
      ],
      { stderr: "pipe", stdout: "pipe" },
    );
    if (actoolProc.exitCode !== 0) {
      throw new Error(`actool failed: ${actoolProc.stderr.toString()}\n${actoolProc.stdout.toString()}`);
    }
    const carPath = join(assetsDir, "Assets.car");
    const carBytes = statSync(carPath).size;
    if (carBytes <= 0) throw new Error("Generated Assets.car is empty");
    console.log(`Generated ${carPath} (${carBytes} bytes)`);
  }
} finally {
  rmSync(iconsetDir, { recursive: true, force: true });
}
