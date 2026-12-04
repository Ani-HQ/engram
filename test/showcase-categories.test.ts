import { describe, expect, test } from "bun:test";
import { showcaseCategory } from "../gateway/src/showcase-categories";
import { showcaseCategoryCases } from "./fixtures/showcase-categories";

describe("recorded showcase tool categories", () => {
  test.each(showcaseCategoryCases)("classifies %s as %s", (tool, category) => {
    expect(showcaseCategory(tool)).toBe(category);
  });
});
