#!/usr/bin/env bun
/**
 * Render vendored brand marks from web/vendor/brands/ into crisp 128x128 transparent
 * PNG imagesets inside the iOS asset catalog.
 * Usage: bun scripts/build-ios-brands.ts [assetsCatalogDir]
 */
import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const catalogDir = resolve(process.argv[2] ?? join(repoRoot, "apps/edith-ios/.build/Assets.xcassets"));

const rawManifest = JSON.parse(readFileSync(join(brandsSrcDir, "manifest.json"), "utf8")) as BrandManifest;
let rendered = 0;

for (const [id, entry] of Object.entries(rawManifest.brands)) {
  const srcPath = join(brandsSrcDir, entry.file);
  const imagesetDir = join(catalogDir, `brand-${id}.imageset`);
  const dstPath = join(imagesetDir, "icon.png");
  mkdirSync(imagesetDir, { recursive: true });

  if (entry.file.endsWith(".svg")) {
    const resvg = new Resvg(readFileSync(srcPath), {
      font: { loadSystemFonts: false },
      fitTo: { mode: "width", value: 128 },
    });
    writeFileSync(dstPath, resvg.render().asPng());
  } else {
    const proc = Bun.spawnSync(
      ["sips", "-Z", "128", "-s", "format", "png", srcPath, "--out", dstPath],
      { stdout: "pipe", stderr: "pipe" }
    );
    if (proc.exitCode !== 0) {
      writeFileSync(dstPath, readFileSync(srcPath));
    }
  }

  const contents = {
    images: [{ idiom: "universal", filename: "icon.png" }],
    info: { author: "xcode", version: 1 },
    properties: {
      "template-rendering-intent": entry.tone === "mono" ? "template" : "original",
    },
  };
  writeFileSync(join(imagesetDir, "Contents.json"), JSON.stringify(contents, null, 2) + "\n");
  rendered += 1;
}

console.log(`Rendered ${rendered} iOS brand imagesets into ${catalogDir}`);
