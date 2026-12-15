#!/usr/bin/env bun
/**
 * Render vendored brand marks from web/vendor/brands/ into crisp 64x64 transparent
 * PNGs + manifest.json for the macOS menu bar app (Engram.app/Contents/Resources/brands).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
const outDir = resolve(process.argv[2] || join(repoRoot, "apps/engram-menubar/.build/brands"));

const rawManifest = JSON.parse(readFileSync(join(brandsSrcDir, "manifest.json"), "utf8")) as BrandManifest;
mkdirSync(outDir, { recursive: true });

const hasRsvg = Boolean(Bun.which("rsvg-convert"));
let ResvgCtor: (new (svg: string | Buffer, opts?: Record<string, unknown>) => { render(): { asPng(): Uint8Array } }) | null = null;
if (!hasRsvg) {
  try {
    const mod = await import("@resvg/resvg-js");
    ResvgCtor = mod.Resvg;
  } catch {
    throw new Error("Neither rsvg-convert nor @resvg/resvg-js is available to rasterize brand SVGs.");
  }
}

const macManifest: Record<string, { file: string; tone: "color" | "mono"; label: string }> = {};
let rendered = 0;

for (const [id, entry] of Object.entries(rawManifest.brands)) {
  const srcPath = join(brandsSrcDir, entry.file);
  if (!existsSync(srcPath)) continue;
  const outFile = `${id}.png`;
  const dstPath = join(outDir, outFile);

  if (entry.file.endsWith(".svg")) {
    if (hasRsvg) {
      const proc = Bun.spawnSync(
        ["rsvg-convert", "-w", "64", "-h", "64", "--keep-aspect-ratio", "-o", dstPath, srcPath],
        { stderr: "pipe" }
      );
      if (proc.exitCode !== 0) {
        throw new Error(`rsvg-convert failed for ${entry.file}: ${proc.stderr.toString()}`);
      }
    } else if (ResvgCtor) {
      const svgText = readFileSync(srcPath, "utf8");
      const resvg = new ResvgCtor(svgText, { fitTo: { mode: "width", value: 64 } });
      writeFileSync(dstPath, resvg.render().asPng());
    }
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
