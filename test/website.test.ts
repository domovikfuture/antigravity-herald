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

  test("index.html resolves every local src/href, includes OpenGraph + JSON-LD, interactive sections, and zero external CDNs", () => {
    const html = readFileSync(path.join(SITE_DIR, "index.html"), "utf8");
    expect(html).toContain('property="og:title"');
    expect(html).toContain('property="og:image"');
    expect(html).toContain('rel="canonical"');
    expect(html).not.toMatch(/\/Users\/(?!your-user)[A-Za-z0-9._-]+/);

    for (const id of [
      'id="ambient-canvas"',
      'id="hero-sim"',
      'id="architecture"',
      'id="patchbay-svg"',
      'id="guardrails-input"',
      'id="voice-demo"',
      'id="mcp-explorer"',
      'id="showcase-img"',
    ]) {
      expect(html).toContain(id);
    }

    expect(html).toContain("<animateMotion");

    const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(ldMatch).not.toBeNull();
    const ldJson = JSON.parse(ldMatch![1]!);
    expect(ldJson["@type"]).toBe("SoftwareApplication");
    expect(ldJson.name).toBe("herald");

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

  test("styles.css has zero bare ease-in transitions and respects reduced motion", () => {
    const css = readFileSync(path.join(SITE_DIR, "styles.css"), "utf8");
    expect(css).not.toMatch(/\bease-in\b(?!-out)/);
    expect(css).toContain("prefers-reduced-motion: reduce");
    expect(css).toContain('data-theme="light"');
  });

  test("app.js parses cleanly, avoids innerHTML, pauses SMIL on reduced motion, and has zero external CDN URLs", () => {
    const js = readFileSync(path.join(SITE_DIR, "app.js"), "utf8");
    expect(() => new Function(js)).not.toThrow();
    expect(js).not.toContain("innerHTML");
    expect(js).toContain("pauseAnimations");
    expect(js).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|www\.w3\.org\/2000\/svg)/);
  });
});
