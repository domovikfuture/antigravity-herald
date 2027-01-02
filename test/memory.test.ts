// Tests for chat-ops spec §7 memory files (src/memory.ts).

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigSchema } from "../src/config";
import {
  MEMORY_FILE_KINDS,
  MEMORY_FILE_NAMES,
  MEMORY_FILE_SPECS,
  MEMORY_TEMPLATES,
  PROJECT_MEMORY_TEMPLATE,
  appendMemoryFact,
  clampMemoryText,
  createProjectMemoryFile,
  isMemoryFileKind,
  loadMemoryFiles,
  loadProjectMemory,
  memoryContributionChars,
  memoryEntryLines,
  memoryFileSpec,
  memoryFilePath,
  memoryLimit,
  patchMemoryLine,
  projectMemoryFileLabel,
  projectMemoryWarning,
  projectMemoryPath,
  removeMemoryLines,
  renderProjectFactsAppendix,
  stripHtmlComments,
  writeMemoryFileAtomic,
  writeMemoryTemplates,
} from "../src/memory";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-memory-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseConfig = appConfigSchema.parse({ projects: [] });

describe("stripHtmlComments", () => {
  test("removes a single-line comment", () => {
    expect(stripHtmlComments("hello <!-- note --> world")).toBe("hello  world");
  });

  test("removes a multi-line comment", () => {
    expect(stripHtmlComments("a\n<!--\nline two\n-->\nb")).toBe("a\n\nb");
  });

  test("removes several comments and keeps the text between them", () => {
    expect(stripHtmlComments("<!--x-->A<!--y-->B<!--z-->")).toBe("AB");
    expect(stripHtmlComments("<!--x-->A\n<!--y-->B")).toBe("A\nB");
  });

  test("keeps text without comments, trimmed", () => {
    expect(stripHtmlComments("  plain text  ")).toBe("plain text");
  });

  test("comment-only input yields an empty string", () => {
    expect(stripHtmlComments("<!-- only a comment -->")).toBe("");
    expect(stripHtmlComments("<!--\nline one\nline two\n-->\n")).toBe("");
  });

  test("normalises CRLF to LF", () => {
    expect(stripHtmlComments("a\r\nb\r\n")).toBe("a\nb");
    expect(stripHtmlComments("<!-- c -->\r\ntext\r\n")).toBe("text");
  });

  test("unterminated comment hides the rest of the file", () => {
    expect(stripHtmlComments("<!-- never closed\nstill open")).toBe("");
  });

  test("text before an unterminated comment is kept", () => {
    expect(stripHtmlComments("keep <!-- rest of file")).toBe("keep");
  });
});

describe("memory file specs and templates", () => {
  test("names, kinds and specs cover exactly soul/user/memory in order", () => {
    expect(MEMORY_FILE_NAMES).toEqual({ soul: "soul.md", user: "user.md", memory: "memory.md" });
    expect([...MEMORY_FILE_KINDS]).toEqual(["soul", "user", "memory"]);
    expect(MEMORY_FILE_SPECS.map((spec) => spec.kind)).toEqual(["soul", "user", "memory"]);
    expect(MEMORY_FILE_SPECS.map((spec) => spec.file)).toEqual(["soul.md", "user.md", "memory.md"]);
    expect(MEMORY_FILE_SPECS.map((spec) => spec.limitKey)).toEqual([
      "soulMaxChars",
      "userMaxChars",
      "memoryMaxChars",
    ]);
    expect(memoryFileSpec("user").label).toContain("user.md");
  });

  test("isMemoryFileKind matches only the three exact kinds", () => {
    for (const kind of MEMORY_FILE_KINDS) expect(isMemoryFileKind(kind)).toBe(true);
    expect(isMemoryFileKind("Soul")).toBe(false);
    expect(isMemoryFileKind("memory.md")).toBe(false);
    expect(isMemoryFileKind("")).toBe(false);
    expect(isMemoryFileKind("other")).toBe(false);
  });

  test("every template contributes nothing, is short, and names its file and config key", () => {
    for (const kind of MEMORY_FILE_KINDS) {
      const template = MEMORY_TEMPLATES[kind];
      const spec = memoryFileSpec(kind);
      expect(stripHtmlComments(template)).toBe("");
      expect(template).toContain(spec.file);
      expect(template).toContain(`memory.${spec.limitKey}`);
      expect(template.trimEnd().split("\n").length).toBeLessThanOrEqual(8);
    }
  });

  test("user.md and memory.md templates show the memory add command", () => {
    expect(MEMORY_TEMPLATES.user).toContain('herald memory add "');
    expect(MEMORY_TEMPLATES.memory).toContain('herald memory add "');
  });
});

describe("limits and paths", () => {
  test("the parsed config carries the real default limits", () => {
    expect(baseConfig.memory).toEqual({
      soulMaxChars: 1500,
      userMaxChars: 2500,
      memoryMaxChars: 2500,
      projectMaxChars: 1500,
      consolidateTimeoutSec: 120,
      autoConsolidate: true,
    });
  });

  test("memoryLimit returns the defaults", () => {
    expect(memoryLimit(baseConfig, "soul")).toBe(1500);
    expect(memoryLimit(baseConfig, "user")).toBe(2500);
    expect(memoryLimit(baseConfig, "memory")).toBe(2500);
  });

  test("memoryLimit honours explicit config values", () => {
    const config = appConfigSchema.parse({ projects: [], memory: { soulMaxChars: 5, userMaxChars: 42 } });
    expect(memoryLimit(config, "soul")).toBe(5);
    expect(memoryLimit(config, "user")).toBe(42);
    expect(memoryLimit(config, "memory")).toBe(2500);
  });

  test("memoryFilePath joins home and file name", () => {
    expect(memoryFilePath("/tmp/hub", "soul")).toBe(join("/tmp/hub", "soul.md"));
    expect(memoryFilePath("/tmp/hub", "memory")).toBe(join("/tmp/hub", "memory.md"));
  });
});

describe("clampMemoryText and memoryContributionChars", () => {
  test("clamp keeps short text trimmed and unchanged", () => {
    expect(clampMemoryText("  ab  ", 10)).toBe("ab");
    expect(clampMemoryText("abcde", 5)).toBe("abcde");
  });

  test("clamp cuts long text to the limit and trims", () => {
    expect(clampMemoryText("abcdefgh  ", 5)).toBe("abcde");
    expect(clampMemoryText("abcde  fgh", 6)).toBe("abcde");
  });

  test("memoryContributionChars counts only text after comments", () => {
    expect(memoryContributionChars("<!-- hidden -->visible")).toBe(7);
    expect(memoryContributionChars(MEMORY_TEMPLATES.memory)).toBe(0);
  });
});

describe("loadMemoryFiles", () => {
  test("missing files: empty texts, exists false, spec order, no warnings", () => {
    const home = makeTempHome();
    const loaded = loadMemoryFiles(home, baseConfig);
    expect(loaded.persona).toBe("");
    expect(loaded.user).toBe("");
    expect(loaded.memory).toBe("");
    expect(loaded.warnings).toEqual([]);
    expect(loaded.files.map((status) => status.kind)).toEqual(["soul", "user", "memory"]);
    for (const status of loaded.files) {
      expect(status.exists).toBe(false);
      expect(status.chars).toBe(0);
      expect(status.truncated).toBe(false);
      expect(status.path).toBe(join(home, `${status.kind}.md`));
    }
  });

  test("comment-only files contribute nothing", () => {
    const home = makeTempHome();
    for (const kind of MEMORY_FILE_KINDS) {
      writeFileSync(memoryFilePath(home, kind), MEMORY_TEMPLATES[kind], "utf8");
    }
    const loaded = loadMemoryFiles(home, baseConfig);
    expect(loaded.persona).toBe("");
    expect(loaded.user).toBe("");
    expect(loaded.memory).toBe("");
    expect(loaded.warnings).toEqual([]);
    for (const status of loaded.files) {
      expect(status.exists).toBe(true);
      expect(status.chars).toBe(0);
    }
  });

  test("real text is returned trimmed with correct char counts", () => {
    const home = makeTempHome();
    writeFileSync(join(home, "soul.md"), "  Calm helper persona.  \n", "utf8");
    writeFileSync(join(home, "user.md"), "Prefers short answers.", "utf8");
    writeFileSync(join(home, "memory.md"), "<!-- notes -->\n- deploy via bun\n", "utf8");
    const loaded = loadMemoryFiles(home, baseConfig);
    expect(loaded.persona).toBe("Calm helper persona.");
    expect(loaded.user).toBe("Prefers short answers.");
    expect(loaded.memory).toBe("- deploy via bun");
    expect(loaded.files[0]!.chars).toBe("Calm helper persona.".length);
    expect(loaded.files[2]!.chars).toBe("- deploy via bun".length);
    expect(loaded.warnings).toEqual([]);
  });

  test("a file over its limit is truncated, flagged and warned about", () => {
    const home = makeTempHome();
    const config = appConfigSchema.parse({ projects: [], memory: { soulMaxChars: 5 } });
    writeFileSync(join(home, "soul.md"), "abcdefghij", "utf8");
    const loaded = loadMemoryFiles(home, config);
    const soul = loaded.files[0]!;
    expect(soul.truncated).toBe(true);
    expect(soul.chars).toBe(10);
    expect(soul.limit).toBe(5);
    expect(loaded.persona).toBe("abcde");
    expect(loaded.persona.length).toBe(5);
    expect(loaded.warnings.length).toBe(1);
    const warning = loaded.warnings[0]!;
    expect(warning).toContain("soul.md");
    expect(warning).toContain("10");
    expect(warning).toContain("5");
    expect(warning).toContain("memory.soulMaxChars");
    expect(warning).toContain('herald memory show');
  });

  test("a file exactly at its limit is not truncated", () => {
    const home = makeTempHome();
    const config = appConfigSchema.parse({ projects: [], memory: { soulMaxChars: 5 } });
    writeFileSync(join(home, "soul.md"), "abcde", "utf8");
    const loaded = loadMemoryFiles(home, config);
    expect(loaded.files[0]!.truncated).toBe(false);
    expect(loaded.persona).toBe("abcde");
    expect(loaded.warnings).toEqual([]);
  });

  test("custom limits are honoured per file", () => {
    const home = makeTempHome();
    const config = appConfigSchema.parse({ projects: [], memory: { soulMaxChars: 5, userMaxChars: 3 } });
    writeFileSync(join(home, "user.md"), "abcd", "utf8");
    const loaded = loadMemoryFiles(home, config);
    expect(loaded.files[0]!.limit).toBe(5);
    expect(loaded.files[1]!.limit).toBe(3);
    expect(loaded.files[2]!.limit).toBe(2500);
    expect(loaded.user).toBe("abc");
    expect(loaded.files[1]!.truncated).toBe(true);
    expect(loaded.files.filter((status) => status.truncated).length).toBe(1);
  });

  test("an unreadable file (directory) is reported without throwing", () => {
    const home = makeTempHome();
    mkdirSync(join(home, "soul.md"), { recursive: true });
    const loaded = loadMemoryFiles(home, baseConfig);
    const soul = loaded.files[0]!;
    expect(soul.exists).toBe(true);
    expect(soul.chars).toBe(0);
    expect(soul.truncated).toBe(false);
    expect(loaded.persona).toBe("");
    expect(loaded.files[1]!.exists).toBe(false);
    expect(loaded.warnings).toEqual([]);
  });
});

describe("writeMemoryTemplates", () => {
  test("creates exactly the three missing files with the template content", () => {
    const home = makeTempHome();
    const created = writeMemoryTemplates(home);
    expect(created).toEqual([
      join(home, "soul.md"),
      join(home, "user.md"),
      join(home, "memory.md"),
    ]);
    for (const kind of MEMORY_FILE_KINDS) {
      expect(readFileSync(memoryFilePath(home, kind), "utf8")).toBe(MEMORY_TEMPLATES[kind]);
    }
  });

  test("never overwrites an existing file", () => {
    const home = makeTempHome();
    writeFileSync(join(home, "user.md"), "keep me", "utf8");
    const created = writeMemoryTemplates(home);
    expect(created.length).toBe(2);
    expect(created).not.toContain(join(home, "user.md"));
    expect(readFileSync(join(home, "user.md"), "utf8")).toBe("keep me");
    expect(readFileSync(join(home, "soul.md"), "utf8")).toBe(MEMORY_TEMPLATES.soul);
  });
});

describe("appendMemoryFact", () => {
  test("appends into empty raw with a trailing newline", () => {
    const result = appendMemoryFact("", "alpha fact", "memory", 100);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe("- alpha fact\n");
  });

  test("appends into a comment-only template: comments kept, entry on its own line", () => {
    const result = appendMemoryFact(MEMORY_TEMPLATES.memory, "beta fact", "memory", 500);
    expect(result.error).toBeUndefined();
    const raw = result.raw!;
    expect(raw.startsWith("<!--")).toBe(true);
    expect(raw.endsWith("-->\n\n- beta fact\n")).toBe(true);
    expect(stripHtmlComments(raw)).toBe("- beta fact");
    expect(memoryEntryLines(raw)).toEqual(["- beta fact"]);
  });

  test("appends after text with and without a trailing newline", () => {
    expect(appendMemoryFact("hello", "f1", "memory", 100).raw).toBe("hello\n- f1\n");
    expect(appendMemoryFact("hello\n", "f1", "memory", 100).raw).toBe("hello\n- f1\n");
    expect(appendMemoryFact("hello\n\n", "f1", "memory", 100).raw).toBe("hello\n\n- f1\n");
  });

  test("refuses an empty fact", () => {
    expect(appendMemoryFact("- x\n", "   ", "memory", 100).error).toBe("the fact is empty");
    expect(appendMemoryFact("- x\n", "", "memory", 100).raw).toBeUndefined();
  });

  test("refuses exact duplicates of the entry and of the bare fact", () => {
    expect(appendMemoryFact("- alpha\n", "alpha", "memory", 100).error).toBe("already saved: alpha");
    expect(appendMemoryFact("alpha\n", "alpha", "memory", 100).error).toBe("already saved: alpha");
    expect(appendMemoryFact("- alpha\n", "  alpha  ", "memory", 100).error).toBe("already saved: alpha");
    expect(appendMemoryFact("- alpha\n- beta\n", "alpha", "memory", 100).error).toBe("already saved: alpha");
  });

  test("comment lines do not count as duplicates", () => {
    const result = appendMemoryFact("<!-- - alpha -->\n", "alpha", "memory", 100);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe("<!-- - alpha -->\n\n- alpha\n");
    expect(memoryEntryLines(result.raw!)).toEqual(["- alpha"]);
  });

  test("refuses an append that would overflow the limit", () => {
    const fact = "way too long fact";
    const result = appendMemoryFact("", fact, "memory", 5);
    const wouldBe = memoryContributionChars(`- ${fact}\n`);
    expect(result.raw).toBeUndefined();
    expect(result.error).toContain("memory.md");
    expect(result.error).toContain("memory.memoryMaxChars");
    expect(result.error).toContain("5");
    expect(result.error).toContain(String(wouldBe));
  });

  test("an append that fits the limit exactly is accepted", () => {
    const probe = appendMemoryFact("", "abc", "memory", 999).raw!;
    const limit = memoryContributionChars(probe);
    const result = appendMemoryFact("", "abc", "memory", limit);
    expect(result.error).toBeUndefined();
    expect(memoryContributionChars(result.raw!)).toBe(limit);
    const templateProbe = appendMemoryFact(MEMORY_TEMPLATES.soul, "t", "soul", 9999).raw!;
    const fit = appendMemoryFact(MEMORY_TEMPLATES.soul, "t", "soul", memoryContributionChars(templateProbe));
    expect(fit.error).toBeUndefined();
    expect(memoryContributionChars(fit.raw!)).toBe(memoryContributionChars(templateProbe));
  });
});

describe("removeMemoryLines", () => {
  test("removes every matching entry, keeps comments and blank lines, counts removals", () => {
    const raw = "<!--\nshared notes\n-->\n\n- alpha one\n- drop this\n- beta\n\n- also drop this one\n";
    const result = removeMemoryLines(raw, "drop", "memory");
    expect(result.error).toBeUndefined();
    expect(result.removed).toBe(2);
    expect(result.raw).toBe("<!--\nshared notes\n-->\n\n- alpha one\n- beta\n\n");
    expect(memoryEntryLines(result.raw!)).toEqual(["- alpha one", "- beta"]);
    expect(result.raw!.endsWith("\n")).toBe(true);
  });

  test("matching is a plain case-sensitive includes", () => {
    expect(removeMemoryLines("- Keep this\n", "keep", "memory").error).toBe(
      'no entry containing "keep" in memory.md',
    );
    const result = removeMemoryLines("- deploy via bun\n", "via bun", "memory");
    expect(result.removed).toBe(1);
    expect(result.raw).toBe("");
  });

  test("a match inside a comment is kept", () => {
    const raw = "<!--\ndrop me too\n-->\n- outside\n";
    const result = removeMemoryLines(raw, "drop", "memory");
    expect(result.error).toBe('no entry containing "drop" in memory.md');
    expect(result.raw).toBeUndefined();
    expect(result.removed).toBeUndefined();
  });

  test("no match errors naming the file and the substring", () => {
    const result = removeMemoryLines("- a\n", "zzz", "user");
    expect(result.raw).toBeUndefined();
    expect(result.removed).toBeUndefined();
    expect(result.error).toBe('no entry containing "zzz" in user.md');
  });

  test("an empty substring errors", () => {
    expect(removeMemoryLines("- a\n", "  ", "memory").error).toBe("the substring is empty");
    expect(removeMemoryLines("- a\n", "", "memory").error).toBe("the substring is empty");
  });

  test("removing the last line leaves an empty raw", () => {
    expect(removeMemoryLines("- only\n", "only", "memory")).toEqual({ raw: "", removed: 1 });
  });
});

describe("memoryEntryLines", () => {
  test("excludes comments and blank lines, keeps inner spacing untrimmed", () => {
    const raw = "<!--\nc\n- hidden\n-->\n\n  spaced  \n\n- e\n";
    expect(memoryEntryLines(raw)).toEqual(["  spaced  ", "- e"]);
  });

  test("strips CR from CRLF lines", () => {
    expect(memoryEntryLines("- a\r\n- b\r\n")).toEqual(["- a", "- b"]);
  });

  test("an unterminated comment hides all following lines", () => {
    expect(memoryEntryLines("- visible\n<!-- dangling\n- hidden\n")).toEqual(["- visible"]);
  });
});

describe("writeMemoryFileAtomic", () => {
  test("writes content and replaces existing content", () => {
    const home = makeTempHome();
    const path = join(home, "memory.md");
    writeMemoryFileAtomic(path, "one\n");
    expect(readFileSync(path, "utf8")).toBe("one\n");
    writeMemoryFileAtomic(path, "two\n");
    expect(readFileSync(path, "utf8")).toBe("two\n");
  });

  test("a new file gets mode 0600 and an existing file keeps its mode", () => {
    const home = makeTempHome();
    const fresh = join(home, "memory.md");
    writeMemoryFileAtomic(fresh, "x\n");
    expect(statSync(fresh).mode & 0o777).toBe(0o600);
    const existing = join(home, "user.md");
    writeFileSync(existing, "y\n", { mode: 0o644 });
    chmodSync(existing, 0o644);
    writeMemoryFileAtomic(existing, "z\n");
    expect(statSync(existing).mode & 0o777).toBe(0o644);
    expect(readFileSync(existing, "utf8")).toBe("z\n");
  });

  test("leaves no temporary file behind", () => {
    const home = makeTempHome();
    writeMemoryFileAtomic(join(home, "memory.md"), "content\n");
    const leftovers = readdirSync(home).filter((name) => name.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  test("a failing rename removes the temp file and rethrows (the home stays clean)", () => {
    const home = makeTempHome();
    // A directory at the target path makes the rename fail after the temp file was written.
    mkdirSync(join(home, "memory.md"));
    expect(() => writeMemoryFileAtomic(join(home, "memory.md"), "content\n")).toThrow();
    expect(readdirSync(home).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(statSync(join(home, "memory.md")).isDirectory()).toBe(true);
  });
});

describe("patchMemoryLine", () => {
  test("rewrites the single matching line, keeps every other line byte-for-byte", () => {
    const raw = "<!--\nshared notes\n-->\n\n- alpha\n\n- beta\n";
    const result = patchMemoryLine(raw, "alpha", "ALPHA two", "memory.md", 500);
    expect(result.error).toBeUndefined();
    expect(result.patched).toBe(1);
    expect(result.raw).toBe("<!--\nshared notes\n-->\n\n- ALPHA two\n\n- beta\n");
    expect(result.raw!.endsWith("\n")).toBe(true);
  });

  test("a leading dash-space in the new text is not doubled and the new text is trimmed", () => {
    expect(patchMemoryLine("- alpha\n", "alpha", "-  beta fact  ", "memory.md", 500).raw).toBe("- beta fact\n");
    expect(patchMemoryLine("- alpha\n", "alpha", "  gamma  ", "memory.md", 500).raw).toBe("- gamma\n");
  });

  test("a visible line written without the dash prefix gets one", () => {
    expect(patchMemoryLine("alpha plain\n", "alpha", "alpha renamed", "memory.md", 500).raw).toBe("- alpha renamed\n");
  });

  test("no candidate names the old text and the file label verbatim", () => {
    const noMatch = patchMemoryLine("- alpha\n- beta\n", "gamma", "delta", "memory.md", 500);
    expect(noMatch.error).toBe('no entry containing "gamma" in memory.md');
    expect(noMatch.raw).toBeUndefined();
    expect(noMatch.patched).toBeUndefined();
    const nested = patchMemoryLine("- alpha\n", "gamma", "delta", "projects/shop/memory.md", 500);
    expect(nested.error).toBe('no entry containing "gamma" in projects/shop/memory.md');
  });

  test("two candidates are ambiguous", () => {
    const result = patchMemoryLine("- support line\n- report line\n", "port", "x", "memory.md", 500);
    expect(result.error).toBe('ambiguous: 2 entries contain "port" — name a longer span');
    expect(result.raw).toBeUndefined();
    expect(result.patched).toBeUndefined();
  });

  test("the new text already saved as another entry is a refusal, with and without the dash", () => {
    expect(patchMemoryLine("- alpha\n- beta\n", "alpha", "beta", "memory.md", 500).error).toBe("already saved: beta");
    expect(patchMemoryLine("- alpha\n- beta\n", "alpha", "- beta", "memory.md", 500).error).toBe("already saved: beta");
    // The patched line itself does not count: patching a line to its own text succeeds.
    const selfPatch = patchMemoryLine("- alpha\n", "alpha", "alpha", "memory.md", 500);
    expect(selfPatch.error).toBeUndefined();
    expect(selfPatch.raw).toBe("- alpha\n");
    expect(selfPatch.patched).toBe(1);
  });

  test("empty old text and empty new text refuse", () => {
    expect(patchMemoryLine("- alpha\n", "", "beta", "memory.md", 500).error).toBe("the old text is empty");
    expect(patchMemoryLine("- alpha\n", "   ", "beta", "memory.md", 500).error).toBe("the old text is empty");
    expect(patchMemoryLine("- alpha\n", "alpha", "", "memory.md", 500).error).toBe("the new text is empty");
    expect(patchMemoryLine("- alpha\n", "alpha", "  ", "memory.md", 500).error).toBe("the new text is empty");
    expect(patchMemoryLine("- alpha\n", "alpha", "- ", "memory.md", 500).error).toBe("the new text is empty");
    expect(patchMemoryLine("- alpha\n", "alpha", "-", "memory.md", 500).error).toBe("the new text is empty");
    // Rule order: the old text is checked before the new text, the new text
    // before the candidate scan.
    expect(patchMemoryLine("- alpha\n", " ", " ", "memory.md", 500).error).toBe("the old text is empty");
    expect(patchMemoryLine("- alpha\n", "zzz", "-", "memory.md", 500).error).toBe("the new text is empty");
  });

  test("a patch over the limit refuses with the real total; exactly at the limit is accepted", () => {
    const raw = "- alpha\n";
    const next = "delta with a fairly long body of text here";
    const probe = patchMemoryLine(raw, "alpha", next, "memory.md", 10_000).raw!;
    const total = memoryContributionChars(probe);
    expect(total).toBeGreaterThan(40);
    const overLimit = patchMemoryLine(raw, "alpha", next, "memory.md", 40);
    expect(overLimit.error).toBe(
      `patching it would make memory.md exceed its limit (40 chars after comments; it would be ${total})`,
    );
    expect(overLimit.raw).toBeUndefined();
    const atLimit = patchMemoryLine(raw, "alpha", next, "memory.md", total);
    expect(atLimit.error).toBeUndefined();
    expect(atLimit.patched).toBe(1);
    expect(memoryContributionChars(atLimit.raw!)).toBe(total);
  });

  test("a hub file's over-limit refusal is add's text with the verb swapped; a project label keeps the bare number", () => {
    const raw = "- alpha\n";
    const fact = "delta with a fairly long body of text here";
    const total = memoryContributionChars(patchMemoryLine(raw, "alpha", fact, "memory.md", 10_000).raw!);
    const patched = patchMemoryLine(raw, "alpha", fact, "memory.md", 40, "memory");
    expect(patched.error).toBe(
      `patching it would make memory.md exceed its limit (memory.memoryMaxChars = 40 chars after comments; it would be ${total})`,
    );
    const added = appendMemoryFact("", fact, "memory", 40);
    expect(added.error?.replace(/^adding/, "patching")).toBe(patched.error);
    expect(patchMemoryLine(raw, "alpha", fact, "user.md", 40, "user").error).toContain("(memory.userMaxChars = 40 chars after comments;");
    // A project facts file has no config key of its own: the bare number, as before.
    expect(patchMemoryLine(raw, "alpha", fact, "projects/shop/memory.md", 40).error).toBe(
      `patching it would make projects/shop/memory.md exceed its limit (40 chars after comments; it would be ${total})`,
    );
  });

  test("an inline comment on the patched line is dropped; comment blocks and blank lines elsewhere are kept", () => {
    const raw = "<!--\nheader\n-->\n\n- alpha <!-- keep -->\n\n<!-- tail -->\n";
    const result = patchMemoryLine(raw, "alpha", "alpha next", "memory.md", 500);
    expect(result.error).toBeUndefined();
    expect(result.patched).toBe(1);
    expect(result.raw).toBe("<!--\nheader\n-->\n\n- alpha next\n\n<!-- tail -->\n");
  });

  test("a match inside an inline comment of another line is not a candidate", () => {
    const result = patchMemoryLine("- alpha <!-- port note -->\n", "port", "x", "memory.md", 500);
    expect(result.error).toBe('no entry containing "port" in memory.md');
    expect(result.raw).toBeUndefined();
  });

  test("a comment that opens on the patched line and closes later keeps hiding its lines (judge note)", () => {
    const raw = "- alpha <!-- notes\nstill a comment\n-->\n- beta\n";
    const result = patchMemoryLine(raw, "alpha", "alpha next", "memory.md", 500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe("- alpha next <!-- notes\nstill a comment\n-->\n- beta\n");
    // The comment body stays hidden: no new entry appears, and it contributes nothing to the limit
    // (only the space before the carried `<!--` is left of the whole block).
    expect(memoryEntryLines(result.raw!)).toEqual(["- alpha next <!-- notes", "- beta"]);
    expect(memoryContributionChars(result.raw!)).toBe(memoryContributionChars("- alpha next \n- beta\n"));
    expect(memoryContributionChars(result.raw!)).toBeLessThan(result.raw!.length);
    // A closed comment before an open one: only the last `<!--` decides.
    const closedThenOpen = "- alpha <!-- a --> b <!-- notes\nhidden\n-->\n- beta\n";
    expect(patchMemoryLine(closedThenOpen, "alpha", "alpha next", "memory.md", 500).raw).toBe(
      "- alpha next <!-- notes\nhidden\n-->\n- beta\n",
    );
    // Trailing spaces after the carried opening are dropped; a comment closed on the line is dropped.
    expect(patchMemoryLine("- alpha <!-- notes   \nhidden\n-->\n", "alpha", "alpha next", "memory.md", 500).raw).toBe(
      "- alpha next <!-- notes\nhidden\n-->\n",
    );
    const closed = "- alpha <!-- a --> b <!-- tail -->\n- beta\n";
    expect(patchMemoryLine(closed, "alpha", "alpha next", "memory.md", 500).raw).toBe("- alpha next\n- beta\n");
  });

  test("a line inside a comment block and a line after an unterminated comment are never candidates", () => {
    const block = "<!--\n- alpha\n-->\n";
    expect(patchMemoryLine(block, "alpha", "x", "memory.md", 500).error).toBe(
      'no entry containing "alpha" in memory.md',
    );
    const dangling = "- visible\n<!-- dangling\n- alpha\n";
    expect(patchMemoryLine(dangling, "alpha", "x", "memory.md", 500).error).toBe(
      'no entry containing "alpha" in memory.md',
    );
  });

  test("CRLF input is fully normalised and a missing trailing newline is added", () => {
    const result = patchMemoryLine("- alpha\r\n\r\n- beta\r\n", "beta", "beta next", "memory.md", 500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe("- alpha\n\n- beta next\n");
    expect(result.raw!.includes("\r")).toBe(false);
    const noTrailing = patchMemoryLine("- alpha\n- beta", "beta", "beta next", "memory.md", 500);
    expect(noTrailing.raw).toBe("- alpha\n- beta next\n");
  });

  test("matching is case-sensitive", () => {
    expect(patchMemoryLine("- alpha\n", "Alpha", "x", "memory.md", 500).error).toBe(
      'no entry containing "Alpha" in memory.md',
    );
    expect(patchMemoryLine("- alpha\n", "alpha", "x", "memory.md", 500).patched).toBe(1);
  });

  test("a refusal never returns raw, a success never returns error", () => {
    const refusals = [
      patchMemoryLine("- alpha\n", "", "x", "memory.md", 500),
      patchMemoryLine("- alpha\n", "alpha", "", "memory.md", 500),
      patchMemoryLine("- alpha\n", "zzz", "x", "memory.md", 500),
      patchMemoryLine("- alpha\n- alpha again\n", "alpha", "x", "memory.md", 500),
      patchMemoryLine("- alpha\n- beta\n", "alpha", "beta", "memory.md", 500),
      patchMemoryLine("- alpha\n", "alpha", "x", "memory.md", 1),
    ];
    for (const refusal of refusals) {
      expect(refusal.raw).toBeUndefined();
      expect(refusal.patched).toBeUndefined();
      expect(typeof refusal.error).toBe("string");
    }
    const success = patchMemoryLine("- alpha\n", "alpha", "beta", "memory.md", 500);
    expect(success.error).toBeUndefined();
    expect(success.raw).toBe("- beta\n");
    expect(success.patched).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Judge notes (Task 23 review): surrogate-safe clamp, unreadable flag,
// comment-aware entry matching, CRLF normalisation
// ---------------------------------------------------------------------------

describe("memory unit — judge notes", () => {
  test("clampMemoryText never splits a UTF-16 surrogate pair at the limit", () => {
    // "😀" is two code units (D83D DE00): a limit of 3 would cut inside it.
    expect(clampMemoryText("ab😀cd", 3)).toBe("ab");
    expect(clampMemoryText("ab😀cd", 4)).toBe("ab😀");
    expect(clampMemoryText("ab😀cd", 10)).toBe("ab😀cd");
  });

  test("loadMemoryFiles flags an unreadable entry (a directory named soul.md) as unreadable, not comments-only", () => {
    const home = makeTempHome();
    mkdirSync(join(home, "soul.md"));
    const memory = loadMemoryFiles(home, baseConfig);
    const soul = memory.files.find((status) => status.kind === "soul")!;
    expect(soul.exists).toBe(true);
    expect(soul.unreadable).toBe(true);
    expect(soul.chars).toBe(0);
    expect(memory.persona).toBe("");
    expect(memory.warnings).toEqual([]);
    // A readable comment-only file is NOT unreadable.
    writeFileSync(join(home, "user.md"), MEMORY_TEMPLATES.user);
    const user = loadMemoryFiles(home, baseConfig).files.find((status) => status.kind === "user")!;
    expect(user.unreadable).toBe(false);
    expect(user.chars).toBe(0);
  });

  test("appendMemoryFact: an inline comment on an entry does not hide a duplicate", () => {
    const raw = "<!-- notes -->\n- alpha <!-- keep -->\n";
    expect(appendMemoryFact(raw, "alpha", "memory", 2500).error).toBe("already saved: alpha");
    expect(appendMemoryFact(raw, "- alpha", "memory", 2500).error).toBe("already saved: - alpha");
    expect(appendMemoryFact(raw, "beta", "memory", 2500).raw).toBe(`${raw}- beta\n`);
  });

  test("appendMemoryFact normalises CRLF input to LF", () => {
    const raw = "<!-- notes -->\r\n- alpha\r\n";
    expect(appendMemoryFact(raw, "beta", "memory", 2500).raw).toBe("<!-- notes -->\n- alpha\n- beta\n");
  });

  test("removeMemoryLines matches the visible text only: a substring inside an inline comment keeps the entry", () => {
    const raw = "<!-- notes -->\n- alpha <!-- keep -->\n- beta\n";
    expect(removeMemoryLines(raw, "keep", "memory").error).toBe('no entry containing "keep" in memory.md');
    const removed = removeMemoryLines(raw, "alpha", "memory");
    expect(removed.removed).toBe(1);
    expect(removed.raw).toBe("<!-- notes -->\n- beta\n");
  });
});

describe("project facts (spec §3.2)", () => {
  test("projectMemoryPath joins home/projects/<slug>/memory.md and the label is projects/<slug>/memory.md", () => {
    const home = makeTempHome();
    expect(projectMemoryPath(home, "web")).toBe(join(home, "projects", "web", "memory.md"));
    expect(projectMemoryFileLabel("web")).toBe("projects/web/memory.md");
  });

  test("PROJECT_MEMORY_TEMPLATE is comment-only and names the file, the config key and the CLI flag", () => {
    expect(stripHtmlComments(PROJECT_MEMORY_TEMPLATE)).toBe("");
    expect(PROJECT_MEMORY_TEMPLATE).toContain("projects/<slug>/memory.md");
    expect(PROJECT_MEMORY_TEMPLATE).toContain("memory.projectMaxChars");
    expect(PROJECT_MEMORY_TEMPLATE).toContain("--project <slug>");
  });

  test("loadProjectMemory on a missing file: empty status with the limit from config.memory.projectMaxChars", () => {
    const home = makeTempHome();
    const status = loadProjectMemory(home, "web", baseConfig);
    expect(status.slug).toBe("web");
    expect(status.path).toBe(join(home, "projects", "web", "memory.md"));
    expect(status.exists).toBe(false);
    expect(status.unreadable).toBe(false);
    expect(status.text).toBe("");
    expect(status.chars).toBe(0);
    expect(status.truncated).toBe(false);
    expect(status.limit).toBe(baseConfig.memory.projectMaxChars);
  });

  test("a file holding only the template contributes nothing", () => {
    const home = makeTempHome();
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    writeFileSync(projectMemoryPath(home, "web"), PROJECT_MEMORY_TEMPLATE);
    const status = loadProjectMemory(home, "web", baseConfig);
    expect(status.exists).toBe(true);
    expect(status.unreadable).toBe(false);
    expect(status.text).toBe("");
    expect(status.chars).toBe(0);
    expect(status.truncated).toBe(false);
  });

  test("comment block, blank line and two entries with CRLF: stripped, LF-normalised, trimmed", () => {
    const home = makeTempHome();
    const raw = "<!--\nproject notes\r\n-->\r\n\r\n- Release is bun release\r\n- Tests never touch the network\r\n";
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    writeFileSync(projectMemoryPath(home, "web"), raw);
    const status = loadProjectMemory(home, "web", baseConfig);
    expect(status.exists).toBe(true);
    expect(status.text).toBe("- Release is bun release\n- Tests never touch the network");
    expect(status.chars).toBe(status.text.length);
    expect(status.chars).toBe(stripHtmlComments(raw).length);
    expect(status.truncated).toBe(false);
  });

  test("over the limit: chars counts everything, text is clamped to memory.projectMaxChars", () => {
    const home = makeTempHome();
    const config = appConfigSchema.parse({ projects: [], memory: { projectMaxChars: 10 } });
    const fact = "a".repeat(20); // a 20-char entry; its line "- <fact>" is 22 chars
    const raw = `${PROJECT_MEMORY_TEMPLATE}- ${fact}\n`;
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    writeFileSync(projectMemoryPath(home, "web"), raw);
    const status = loadProjectMemory(home, "web", config);
    const stripped = stripHtmlComments(raw);
    expect(status.chars).toBe(stripped.length);
    expect(status.chars).toBe(22);
    expect(status.truncated).toBe(true);
    expect(status.text).toBe(clampMemoryText(stripped, 10));
    expect(status.text.length).toBeLessThanOrEqual(10);
  });

  test("a directory named memory.md is unreadable: exists true, nothing injected, no truncation", () => {
    const home = makeTempHome();
    mkdirSync(projectMemoryPath(home, "web"), { recursive: true });
    const status = loadProjectMemory(home, "web", baseConfig);
    expect(status.exists).toBe(true);
    expect(status.unreadable).toBe(true);
    expect(status.text).toBe("");
    expect(status.chars).toBe(0);
    expect(status.truncated).toBe(false);
  });

  test("renderProjectFactsAppendix: empty for missing, unreadable and comment-only; exact text otherwise", () => {
    expect(renderProjectFactsAppendix(loadProjectMemory(makeTempHome(), "web", baseConfig))).toBe("");

    const commentHome = makeTempHome();
    mkdirSync(join(commentHome, "projects", "web"), { recursive: true });
    writeFileSync(projectMemoryPath(commentHome, "web"), PROJECT_MEMORY_TEMPLATE);
    expect(renderProjectFactsAppendix(loadProjectMemory(commentHome, "web", baseConfig))).toBe("");

    const unreadableHome = makeTempHome();
    mkdirSync(projectMemoryPath(unreadableHome, "web"), { recursive: true });
    expect(renderProjectFactsAppendix(loadProjectMemory(unreadableHome, "web", baseConfig))).toBe("");

    const entryHome = makeTempHome();
    mkdirSync(join(entryHome, "projects", "web"), { recursive: true });
    writeFileSync(projectMemoryPath(entryHome, "web"), `${PROJECT_MEMORY_TEMPLATE}- Release is bun release\n`);
    const status = loadProjectMemory(entryHome, "web", baseConfig);
    expect(renderProjectFactsAppendix(status)).toBe(
      "Project facts (web) — what is true about this repository in every task:\n- Release is bun release",
    );
  });

  test("createProjectMemoryFile creates the template file 0600 once and never clobbers an existing file", () => {
    const home = makeTempHome();
    const path = createProjectMemoryFile(home, "web");
    expect(path).toBe(join(home, "projects", "web", "memory.md"));
    expect(existsSync(join(home, "projects", "web"))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(PROJECT_MEMORY_TEMPLATE);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // A second call leaves an edited file untouched.
    writeFileSync(path, "<!-- edited -->\n- mine\n");
    expect(createProjectMemoryFile(home, "web")).toBe(path);
    expect(readFileSync(path, "utf8")).toBe("<!-- edited -->\n- mine\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // A file that already exists with another mode keeps its mode and content.
    const other = makeTempHome();
    const otherPath = projectMemoryPath(other, "web");
    mkdirSync(join(other, "projects", "web"), { recursive: true });
    writeFileSync(otherPath, "- preset\n");
    chmodSync(otherPath, 0o644);
    expect(createProjectMemoryFile(other, "web")).toBe(otherPath);
    expect(readFileSync(otherPath, "utf8")).toBe("- preset\n");
    expect(statSync(otherPath).mode & 0o777).toBe(0o644);
  });

  test("projectMemoryWarning states the exact doctor warning for a truncated file", () => {
    const home = makeTempHome();
    const config = appConfigSchema.parse({ projects: [], memory: { projectMaxChars: 10 } });
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    writeFileSync(projectMemoryPath(home, "web"), `${PROJECT_MEMORY_TEMPLATE}- ${"a".repeat(20)}\n`);
    const status = loadProjectMemory(home, "web", config);
    expect(status.truncated).toBe(true);
    expect(projectMemoryWarning(status)).toBe(
      "projects/web/memory.md is 22 chars after comments, over its limit of 10" +
        " (memory.projectMaxChars); the worker and judge prompts get only the first 10" +
        ' — run "herald memory show --project web" and shorten it',
    );
  });

  test("appendMemoryFact with a fileLabel: the label replaces the memory.<key> prefix; success unchanged", () => {
    // Five "- a" entries: 19 chars after comments, still under the limit of 20.
    const raw = "- a\n- a\n- a\n- a\n- a\n";
    const fact = "bbbbb"; // a 5-char fact: the new line "- bbbbb" adds 8 visible chars
    const limit = 20;
    const labelled = appendMemoryFact(raw, fact, "memory", limit, projectMemoryFileLabel("web"));
    const total = memoryContributionChars(`${raw}- ${fact}\n`);
    expect(total).toBe(27);
    expect(labelled.error).toBe(
      `adding it would make projects/web/memory.md exceed its limit (${limit} chars after comments; it would be ${total})`,
    );
    expect(labelled.error).not.toContain("memoryMaxChars");
    expect(labelled.raw).toBeUndefined();

    // A successful append behaves exactly as without the label.
    const withLabel = appendMemoryFact("- x\n", "hello", "memory", 100, projectMemoryFileLabel("web"));
    const withoutLabel = appendMemoryFact("- x\n", "hello", "memory", 100);
    expect(withLabel.raw).toBe("- x\n- hello\n");
    expect(withLabel).toEqual(withoutLabel);
  });

  test("removeMemoryLines with a fileLabel: the label in the no-match error; success unchanged", () => {
    const raw = "<!-- notes -->\n- alpha\n";
    const labelled = removeMemoryLines(raw, "zzz", "memory", projectMemoryFileLabel("web"));
    expect(labelled.error).toBe('no entry containing "zzz" in projects/web/memory.md');

    const withLabel = removeMemoryLines(raw, "alpha", "memory", projectMemoryFileLabel("web"));
    const withoutLabel = removeMemoryLines(raw, "alpha", "memory");
    expect(withLabel.raw).toBe("<!-- notes -->\n");
    expect(withLabel.removed).toBe(1);
    expect(withLabel).toEqual(withoutLabel);
  });
});
