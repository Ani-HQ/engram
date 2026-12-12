import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { remoteRuntimeReferences, runtimeSyntaxErrors } from "./check-runtime-assets";

test("runtime privacy gate rejects remote scripts, styles, fonts, media and direct transports", () => {
  for (const source of ['<script src="https://cdn.example/app.js"></script>', '<script src=https://cdn.example/app.js></script>', '<link rel="stylesheet" href="//cdn.example/font.css">', '<link rel="preconnect" href="https://fonts.example">', '<img src="https://images.example/avatar.png">']) expect(remoteRuntimeReferences(source, ".html").length).toBeGreaterThan(0);
  expect(remoteRuntimeReferences('@font-face { src:url("https://fonts.example/font.woff2") }', ".css").length).toBeGreaterThan(0);
  expect(remoteRuntimeReferences('import("https://cdn.example/module.js")', ".js").length).toBeGreaterThan(0);
  expect(remoteRuntimeReferences('import "https://cdn.example/module.js"', ".js").length).toBeGreaterThan(0);
  expect(remoteRuntimeReferences('fetch("https://analytics.example/collect")', ".js").length).toBeGreaterThan(0);
});

test("ordinary external links, local assets and SVG namespaces do not create remote runtime dependencies", () => {
  expect(remoteRuntimeReferences('<a href="https://github.com/Ani-HQ/engram">Source</a><link rel="canonical" href="https://engram.ani.computer"><script src="/app.js"></script>', ".html")).toEqual([]);
  expect(remoteRuntimeReferences('document.createElementNS("http://www.w3.org/2000/svg", "svg"); fetch("/api/me")', ".js")).toEqual([]);
});

test("browser JavaScript assets parse cleanly without syntax errors", async () => {
  expect(runtimeSyntaxErrors("function broken( {", ".js")).toEqual(["invalid JavaScript syntax"]);
  const queue = ["web"];
  while (queue.length) {
    const dir = queue.shift()!;
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, item.name);
      if (item.isDirectory()) { queue.push(target); continue; }
      const extension = extname(item.name);
      if ((extension === ".js" || extension === ".mjs") && !item.name.endsWith(".test.js")) {
        expect(runtimeSyntaxErrors(readFileSync(target, "utf8"), extension), target).toEqual([]);
      }
    }
  }
  await import("../web/spheres-view.js");
  await import("../web/workboard-view.js");
});
