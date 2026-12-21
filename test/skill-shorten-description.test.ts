// Task 27: the --shorten-description rule (src/skills/shorten-description.ts) —
// whole leading sentences while they fit in 200 characters, else a cut at the
// last space of the first 200 + `…`; never below 10, never above 200. The
// import path that applies it is covered in test/skill-bridge.test.ts.

import { describe, expect, test } from "bun:test";
import { shortenDescription, splitSentences } from "../src/skills/shorten-description";

describe("splitSentences", () => {
  test("a terminator run plus optional closing quotes ends a sentence when whitespace or the end follows", () => {
    expect(splitSentences("One. Two! Three?")).toEqual(["One.", "Two!", "Three?"]);
    expect(splitSentences('Refusal phrase "no brand" / «без бренда». Not for writing.')).toEqual([
      'Refusal phrase "no brand" / «без бренда».',
      "Not for writing.",
    ]);
    expect(splitSentences("Really?! Yes.")).toEqual(["Really?!", "Yes."]);
  });

  test("a terminator glued to the next character (3.14, a domain) or followed by a lowercase word (e.g.) is not a boundary", () => {
    expect(splitSentences("Use e.g. this. Done.")).toEqual(["Use e.g. this.", "Done."]);
    expect(splitSentences("Pin v1.2 of example.com. Then run.")).toEqual(["Pin v1.2 of example.com.", "Then run."]);
    expect(splitSentences("Triggers - the hook asks. eslint runs next.")).toEqual(["Triggers - the hook asks. eslint runs next."]);
  });

  test("no terminator is one sentence; blank input is empty", () => {
    expect(splitSentences("no terminator at all")).toEqual(["no terminator at all"]);
    expect(splitSentences("")).toEqual([]);
    expect(splitSentences("   ")).toEqual([]);
  });
});

describe("shortenDescription", () => {
  const FIRST = "Use when a deployment has to be rolled back to the previous release tag.";
  const SECOND = `Triggers: ${'"rollback", '.repeat(14)}"revert".`;

  test("fits: returned trimmed with whitespace runs collapsed to one space, nothing dropped", () => {
    expect(shortenDescription("  Use when a PDF has to be split.\n")).toBe("Use when a PDF has to be split.");
    expect(shortenDescription("Use when a PDF\n  has to be\t-split.")).toBe("Use when a PDF has to be -split.");
  });

  test("exactly 200 characters is unchanged; 201 is shortened", () => {
    const exactly = `${"e".repeat(199)}.`;
    expect(exactly).toHaveLength(200);
    expect(shortenDescription(exactly)).toBe(exactly);
    const over = `${"z".repeat(200)}.`;
    expect(over).toHaveLength(201);
    // No space anywhere: the hard cut one character shorter, so the … fits.
    expect(shortenDescription(over)).toBe(`${"z".repeat(199)}…`);
    expect(shortenDescription(over)).toHaveLength(200);
  });

  test("whole sentences from the start while they fit: the first sentence kept when the second does not fit", () => {
    expect(FIRST.length + 1 + SECOND.length).toBeGreaterThan(200);
    expect(shortenDescription(`${FIRST} ${SECOND}`)).toBe(FIRST);
    // The original line breaks between the sentences do not survive.
    expect(shortenDescription(`${FIRST}\n${SECOND}`)).toBe(FIRST);
  });

  test("two sentences that fit together are both kept, joined by one space; the rest is dropped", () => {
    const one = "Use when a release has to be rolled back to the previous tag.";
    const two = 'Triggers: "rollback", "revert", "откатить релиз".';
    const three =
      " Not for forward deploys, canary analysis, blue-green cutovers, feature flags, hotfixes or any other release engineering concern that needs its own skill.";
    expect(one.length + 1 + two.length).toBeLessThanOrEqual(200);
    expect(one.length + 1 + two.length + three.length).toBeGreaterThan(200);
    expect(shortenDescription(`${one} ${two}${three}`)).toBe(`${one} ${two}`);
  });

  test("a first sentence that is too long: cut at the last space of the first 200 characters + …", () => {
    // 222 characters in ONE sentence.
    const cut = `Use ${"very ".repeat(40)}long descriptions.`;
    expect(cut).toHaveLength(222);
    expect(shortenDescription(cut)).toBe(`Use ${"very ".repeat(38)}very…`);
    expect(shortenDescription(cut)).toHaveLength(199);
  });

  test("a description without a period: cut at a space + …", () => {
    const noPeriod = "word ".repeat(45);
    expect(noPeriod.trim()).toHaveLength(224);
    expect(shortenDescription(noPeriod)).toBe(`${"word ".repeat(39)}word…`);
    expect(shortenDescription(noPeriod)).toHaveLength(200);
  });

  test("never below 10 characters: a kept prefix under 10 falls through to the cut", () => {
    // "Go." IS a sentence here (the next word starts uppercase) and fits, the 209-character
    // rest does not: the kept prefix would be 3 characters, so the cut rule decides.
    const tiny = `Go. Now ${"detail ".repeat(30)}`;
    expect(splitSentences(tiny)).toEqual(["Go.", `Now ${"detail ".repeat(30)}`.trim()]);
    expect(tiny.trim()).toHaveLength(217);
    expect(shortenDescription(tiny)).toBe(`Go. Now ${"detail ".repeat(26)}detail…`);
    expect(shortenDescription(tiny)).toHaveLength(197);
    // No sentence boundary at all ("Go." is followed by a lowercase word): one 213-character sentence, the same cut.
    const oneSentence = `Go. ${"detail ".repeat(30)}`;
    expect(splitSentences(oneSentence)).toEqual([oneSentence.trim()]);
    expect(shortenDescription(oneSentence)).toBe(`Go. ${"detail ".repeat(27)}detail…`);
  });

  test("the maxChars argument is honoured", () => {
    expect(shortenDescription(`${FIRST} ${SECOND}`, 50)).toBe("Use when a deployment has to be rolled back to…");
    expect(shortenDescription("short", 50)).toBe("short");
  });

  test("Cyrillic text is cut at a space like any other", () => {
    const unit = "Утренняя сводка по плану на день ";
    const long = `${unit.repeat(7)}плюс заметки.`;
    expect(long.length).toBe(244);
    const result = shortenDescription(long);
    expect(result).toBe(`${unit.repeat(5)}Утренняя сводка по плану на день…`);
    expect(result).toHaveLength(198);
  });

  test("whole sentences that fit together are all kept, a closing quote staying with its sentence", () => {
    const unit = 'Refusal phrase "no brand" / «без бренда». Not for writing the text (copywriting) or the look. ';
    const long = `${unit.repeat(3)}`.trim();
    expect(long).toHaveLength(281);
    expect(shortenDescription(long)).toBe(`${unit.repeat(2)}`.trim());
    expect(shortenDescription(long)).toHaveLength(187);
  });
});
