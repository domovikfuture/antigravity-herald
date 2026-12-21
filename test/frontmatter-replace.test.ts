// Task 27: replaceFrontmatterDescription — the byte-for-byte promises of the
// one rewrite --shorten-description makes: only the description's own lines
// change, everything else keeps its bytes. The import path is covered in
// test/skill-bridge.test.ts.

import { describe, expect, test } from "bun:test";
import { parseFrontmatter, replaceFrontmatterDescription } from "../src/skills/frontmatter";

describe("replaceFrontmatterDescription", () => {
  test("a plain, a single-quoted and a double-quoted one-line value each become one single-quoted line", () => {
    expect(replaceFrontmatterDescription("---\nname: a\ndescription: long text here\n---\n\nBody.\n", "it's short")).toBe(
      "---\nname: a\ndescription: 'it''s short'\n---\n\nBody.\n",
    );
    expect(replaceFrontmatterDescription("---\nname: a\ndescription: 'long text'\n---\n", "short")).toBe("---\nname: a\ndescription: 'short'\n---\n");
    expect(replaceFrontmatterDescription('---\nname: a\ndescription: "long \\"text\\""\n---\n', "short")).toBe("---\nname: a\ndescription: 'short'\n---\n");
  });

  test("a | or > block is replaced by one line; the indented lines of other keys stay", () => {
    const text = ["---", "name: a", "tags:", "  - one", "  - two", "description: |", "  first line", "  second line", "version: 2", "---", "", "Body.", ""].join("\n");
    expect(replaceFrontmatterDescription(text, "short")).toBe(
      ["---", "name: a", "tags:", "  - one", "  - two", "description: 'short'", "version: 2", "---", "", "Body.", ""].join("\n"),
    );
    // The last key before the fence: the fence keeps its own ending.
    expect(replaceFrontmatterDescription("---\nname: a\ndescription: >-\n  long one\n  long two\n---\nBody.\n", "short")).toBe(
      "---\nname: a\ndescription: 'short'\n---\nBody.\n",
    );
  });

  test("the LAST description key wins (as in parseFrontmatter); Description:, nested and body occurrences are not keys", () => {
    expect(replaceFrontmatterDescription("---\ndescription: first long\nDescription: Case\n  description: nested\ndescription: second long\n---\nBody.\n", "short")).toBe(
      "---\ndescription: first long\nDescription: Case\n  description: nested\ndescription: 'short'\n---\nBody.\n",
    );
    expect(replaceFrontmatterDescription("---\nname: a\n---\n\ndescription: in the body\n", "short")).toBeNull();
  });

  test("every other line keeps its own ending: CRLF, mixed LF/CRLF and a BOM survive", () => {
    const crlf = "---\r\nname: a\r\ndescription: long\r\nversion: 2\r\n---\r\n\r\nBody line.\r\nBody.\r\n";
    expect(replaceFrontmatterDescription(crlf, "short")).toBe("---\r\nname: a\r\ndescription: 'short'\r\nversion: 2\r\n---\r\n\r\nBody line.\r\nBody.\r\n");
    const mixed = "---\nname: a\r\ndescription: long\nversion: 2\r\n---\nBody.\n";
    expect(replaceFrontmatterDescription(mixed, "short")).toBe("---\nname: a\r\ndescription: 'short'\nversion: 2\r\n---\nBody.\n");
    expect(replaceFrontmatterDescription("\uFEFF---\nname: a\ndescription: long\n---\n", "short")).toBe("\uFEFF---\nname: a\ndescription: 'short'\n---\n");
  });

  test("no closed fence or no description key: null, nothing invented", () => {
    expect(replaceFrontmatterDescription("---\nname: a\ndescription: long", "short")).toBeNull();
    expect(replaceFrontmatterDescription("no frontmatter", "short")).toBeNull();
    expect(replaceFrontmatterDescription("---\nname: a\n---\n", "short")).toBeNull();
  });

  test("the result parses to the replacement with the same name and body", () => {
    const out = replaceFrontmatterDescription("---\nname: a\ndescription: >\n  long one\n  long two\n---\n\nBody.\n", "it's short")!;
    expect(parseFrontmatter(out)).toEqual({ ok: true, name: "a", description: "it's short", body: "Body." });
  });
});
