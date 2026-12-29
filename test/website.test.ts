import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

const SITE_DIR = path.resolve(import.meta.dir, "..", "website");

describe("static product website (GitHub Pages)", () => {
  test("contains all required files and assets", () => {
    for (const rel of [
      "index.html",
      "styles.css",
      "app.js",
      "assets/icon.svg",
      "assets/og-card.png",
      "assets/workbench-dark.png",
      "assets/workbench-light.png",
      "assets/workbench-timeline.png",
      "assets/workbench-analytics.png",
    ]) {
      expect(existsSync(path.join(SITE_DIR, rel))).toBe(true);
    }
  });

  test("index.html resolves every local src/href, includes OpenGraph tags, and has zero external CDN scripts/styles", () => {
    const html = readFileSync(path.join(SITE_DIR, "index.html"), "utf8");
    expect(html).toContain('property="og:title"');
    expect(html).toContain('property="og:image"');
    expect(html).toContain('rel="canonical"');
    expect(html).not.toMatch(/\/Users\/(?!your-user)[A-Za-z0-9._-]+/);

    // No external scripts or stylesheets
    const extScript = /<script[^>]+src="https?:\/\//i.test(html);
    const extStyle = /<link[^>]+rel="stylesheet"[^>]+href="https?:\/\//i.test(html);
    expect(extScript).toBe(false);
    expect(extStyle).toBe(false);

    // Every local asset reference exists on disk
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    for (const ref of refs) {
      if (ref.startsWith("http://") || ref.startsWith("https://") || ref.startsWith("#") || ref === "") continue;
      expect(existsSync(path.join(SITE_DIR, ref))).toBe(true);
    }
  });

  test("app.js parses cleanly with zero syntax errors", () => {
    const js = readFileSync(path.join(SITE_DIR, "app.js"), "utf8");
    expect(() => new Function(js)).not.toThrow();
  });
});
