#!/usr/bin/env bun
/**
 * Render vendored brand marks from web/vendor/brands/ into crisp 64x64 transparent
 * PNGs + manifest.json for the macOS menu bar app.
 * Usage: bun scripts/build-macos-brands.ts [--app-path <App> | outDir]
 */
import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

interface BrandManifestEntry {
  file: string;
  tone: "color" | "mono";
  label: string;
  source?: string;
  license?: string;
}

interface BrandManifest {
  generated: string;
  brands: Record<string, BrandManifestEntry>;
}

const repoRoot = resolve(import.meta.dir, "..");
const brandsSrcDir = join(repoRoot, "web/vendor/brands");
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: { "app-path": { type: "string" } },
  allowPositionals: true,
});
if (positionals.length > 1 || (positionals.length && values["app-path"] !== undefined)) {
  throw new Error("Specify either --app-path <App> or a brands output directory.");
}
const output = resolve(positionals[0] ?? values["app-path"] ?? "/Applications/Edith.app");
const outDir = positionals.length && !output.endsWith(".app")
  ? output
  : join(output, "Contents/Resources/brands");

const rawManifest = JSON.parse(readFileSync(join(brandsSrcDir, "manifest.json"), "utf8")) as BrandManifest;
mkdirSync(outDir, { recursive: true });

const macManifest: Record<string, { file: string; tone: "color" | "mono"; label: string }> = {};
let rendered = 0;

for (const [id, entry] of Object.entries(rawManifest.brands)) {
  const srcPath = join(brandsSrcDir, entry.file);
  const outFile = `${id}.png`;
  const dstPath = join(outDir, outFile);

  if (entry.file.endsWith(".svg")) {
    // Use the same locked renderer as the app icon on every build machine.
    const resvg = new Resvg(readFileSync(srcPath), {
      font: { loadSystemFonts: false },
      fitTo: { mode: "width", value: 64 },
    });
    writeFileSync(dstPath, resvg.render().asPng());
  } else {
    const proc = Bun.spawnSync(
      ["sips", "-Z", "64", "-s", "format", "png", srcPath, "--out", dstPath],
      { stdout: "pipe", stderr: "pipe" }
    );
    if (proc.exitCode !== 0) {
      writeFileSync(dstPath, readFileSync(srcPath));
    }
  }

  macManifest[id] = { file: outFile, tone: entry.tone, label: entry.label };
  rendered += 1;
}

writeFileSync(join(outDir, "manifest.json"), JSON.stringify({ generated: rawManifest.generated, brands: macManifest }, null, 2) + "\n");
console.log(`Rendered ${rendered} brand marks into ${outDir}`);
