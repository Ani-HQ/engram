// Keep every client-facing icon derived from the same small, local vector.
// Run `bun scripts/build-brand-assets.ts` after changing the mark.
import { Resvg } from "@resvg/resvg-js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export function opaquePwaIconSvg(source: string, scale: number): string {
  const pathMatch = source.match(/<path\b[^>]*>/i)?.[0];
  if (!pathMatch) throw new Error("engram-mark.svg missing path element");
  const offset = ((64 * (1 - scale)) / 2).toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" fill="none">\n  <rect width="64" height="64" fill="#13261E"/>\n  <g transform="translate(${offset} ${offset}) scale(${scale})">${pathMatch}</g>\n</svg>\n`;
}

export function monochromeBadgeSvg(source: string): string {
  const dMatch = source.match(/\bd="([^"]+)"/i)?.[1];
  if (!dMatch) throw new Error("engram-mark.svg missing path d");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" fill="none">\n  <g transform="translate(-7.04 -7.04) scale(1.22)"><path d="${dMatch}" fill="#fff" fill-rule="evenodd"/></g>\n</svg>\n`;
}

function pngFromSvg(svg: string, size: number): Buffer {
  return Buffer.from(new Resvg(svg, { font: { loadSystemFonts: false }, fitTo: { mode: "width", value: size } }).render().asPng());
}

if (import.meta.main) {
  const web = new URL("../web/", import.meta.url);
  const source = await readFile(new URL("brand/engram-mark.svg", web), "utf8");
  await mkdir(new URL("brand/", web), { recursive: true });

  // PNG is the interoperable MCP icon. SVG remains available to scalable clients.
  for (const [path, size] of [["brand/engram-mark.png", 512], ["brand/engram-192.png", 192]] as const) {
    await writeFile(new URL(path, web), pngFromSvg(source, size));
  }
  // Full-bleed opaque iOS Home Screen & Android adaptive maskable icons (no rounded alpha cutout corners).
  await writeFile(new URL("apple-touch-icon.png", web), pngFromSvg(opaquePwaIconSvg(source, 0.9), 180));
  await writeFile(new URL("brand/engram-192-maskable.png", web), pngFromSvg(opaquePwaIconSvg(source, 0.7), 192));
  await writeFile(new URL("brand/engram-512-maskable.png", web), pngFromSvg(opaquePwaIconSvg(source, 0.7), 512));
  // Transparent monochrome pulse badge for Android status-bar notifications.
  await writeFile(new URL("brand/engram-badge-96.png", web), pngFromSvg(monochromeBadgeSvg(source), 96));
  await writeFile(new URL("favicon.svg", web), source);

  // A normal multi-resolution ICO, with local PNG payloads and no extra dependency.
  const sizes = [16, 32, 48];
  const images = sizes.map(size => pngFromSvg(source, size));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, index) => {
    const entry = 6 + index * 16;
    header[entry] = size;
    header[entry + 1] = size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(images[index].length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  });
  await writeFile(new URL("favicon.ico", web), Buffer.concat([header, ...images]));
  console.log(`Generated Edith connector icons in ${fileURLToPath(web)}`);
}
