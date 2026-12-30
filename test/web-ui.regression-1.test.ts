import { describe, expect, test } from "bun:test";
import { renderWebUiHtml } from "../src/channels/web-ui";

// Regression: ISSUE-001, ISSUE-002, ISSUE-003, ISSUE-004, ISSUE-005
// Found by /qa on 2026-12-30
// Report: .gstack/tmp/qa-reports/run-20261230T183832Z/qa-report-herald-2026-12-30.md

describe("Web UI QA regressions (ISSUE-001..005)", () => {
  const html = renderWebUiHtml();

  test("ISSUE-001: toast uses readable dwell floor max(4000, words * 400 + 2000)", () => {
    expect(html).toContain("Math.max(4000,");
    expect(html).toContain("* 400 + 2000");
    expect(html).not.toContain("}, 3600);");
  });

  test("ISSUE-002 & ISSUE-003: mobile 720px media query wraps topbar groups and panel headers", () => {
    const mobileIdx = html.indexOf("@media (max-width: 720px)");
    expect(mobileIdx).toBeGreaterThan(-1);
    const mobileBlock = html.slice(mobileIdx, mobileIdx + 1200);
    expect(mobileBlock).toContain(".topbar-left, .topbar-center, .topbar-right");
    expect(mobileBlock).toContain(".panel-header");
    expect(mobileBlock).toContain("flex-wrap: wrap");
  });

  test("ISSUE-004: setSection closes any open task drawer when leaving workspace", () => {
    const fnIdx = html.indexOf("function setSection(section)");
    expect(fnIdx).toBeGreaterThan(-1);
    const fnBody = html.slice(fnIdx, fnIdx + 600);
    expect(fnBody).toContain("closeDrawer()");
  });

  test("ISSUE-005: quota reset label avoids 'resets resetting now'", () => {
    expect(html).toContain('reset.indexOf("resetting")');
  });
});
