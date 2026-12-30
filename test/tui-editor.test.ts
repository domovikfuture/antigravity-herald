// Unit tests for the pure multi-line TUI editor and terminal key/paste parser.

import { describe, expect, test } from "bun:test";
import { PASTE_END, PASTE_START } from "../src/channels/cli-chat";
import {
  MultiLineEditor,
  charDisplayWidth,
  createKeyParser,
  stringDisplayWidth,
  type TuiKey,
} from "../src/channels/tui-editor";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectKeys(options?: { escapeFlushMs?: number }) {
  const keys: TuiKey[] = [];
  const parser = createKeyParser((key) => keys.push(key), options);
  return { keys, parser };
}

describe("display width helpers", () => {
  test("ASCII and Cyrillic have width 1, wide CJK/emoji have width 2, combining marks have width 0", () => {
    expect(charDisplayWidth("")).toBe(0);
    expect(charDisplayWidth("a")).toBe(1);
    expect(charDisplayWidth("Я")).toBe(1);
    expect(charDisplayWidth("ж")).toBe(1);
    expect(charDisplayWidth("⠋")).toBe(1);
    expect(charDisplayWidth("│")).toBe(1);
    expect(charDisplayWidth("\u0301")).toBe(0);
    expect(charDisplayWidth("\ufe0f")).toBe(0);
    expect(charDisplayWidth("\u200d")).toBe(0);
    expect(charDisplayWidth("\x00")).toBe(0);
    expect(charDisplayWidth("中")).toBe(2);
    expect(charDisplayWidth("あ")).toBe(2);
    expect(charDisplayWidth("Ａ")).toBe(2);
    expect(charDisplayWidth("🚀")).toBe(2);
    expect(charDisplayWidth("😀")).toBe(2);
    expect(charDisplayWidth("✅")).toBe(2);

    expect(stringDisplayWidth("hello")).toBe(5);
    expect(stringDisplayWidth("Привет")).toBe(6);
    expect(stringDisplayWidth("e\u0301")).toBe(1);
    expect(stringDisplayWidth("hi 🚀 中!")).toBe(9);
  });
});

describe("MultiLineEditor", () => {
  test("starts empty and tracks value/isEmpty/clear/setValue", () => {
    const editor = new MultiLineEditor();
    expect(editor.isEmpty).toBe(true);
    expect(editor.value).toBe("");

    editor.setValue("line1\r\nline2\rline3");
    expect(editor.isEmpty).toBe(false);
    expect(editor.value).toBe("line1\nline2\nline3");

    editor.clear();
    expect(editor.isEmpty).toBe(true);
    expect(editor.value).toBe("");
  });

  test("ASCII, Cyrillic, and emoji insertion and code-point cursor movement", () => {
    const editor = new MultiLineEditor();
    editor.insertText("AП🚀Z");
    expect(editor.value).toBe("AП🚀Z");

    // Move left over Z, 🚀, П without splitting surrogate pairs.
    editor.moveLeft(); // before Z
    editor.moveLeft(); // before 🚀
    editor.insertText("б");
    expect(editor.value).toBe("AПб🚀Z");

    // Backspace deletes б.
    editor.backspace();
    expect(editor.value).toBe("AП🚀Z");

    // deleteForward deletes the entire 🚀 code point.
    editor.deleteForward();
    expect(editor.value).toBe("AПZ");

    // Move right past Z, then backspace Z, then move home and deleteForward A.
    editor.moveRight();
    editor.backspace();
    expect(editor.value).toBe("AП");
    editor.moveHome();
    editor.deleteForward();
    expect(editor.value).toBe("П");
  });

  test("multi-line paste inserts in the middle of a line", () => {
    const editor = new MultiLineEditor();
    editor.insertText("start end");
    // Move cursor to just after "start ".
    for (let i = 0; i < 3; i += 1) editor.moveLeft();
    editor.insertText("one\r\ntwo\rthree");
    expect(editor.value).toBe("start one\ntwo\nthreeend");

    // Cursor sits right after "three", before "end".
    editor.insertText(" ");
    expect(editor.value).toBe("start one\ntwo\nthree end");
  });

  test("insertNewline splits line and backspace joins lines", () => {
    const editor = new MultiLineEditor();
    editor.insertText("abcdef");
    editor.moveLeft();
    editor.moveLeft();
    editor.moveLeft();
    editor.insertNewline();
    expect(editor.value).toBe("abc\ndef");

    editor.backspace();
    expect(editor.value).toBe("abcdef");
    editor.insertText("|");
    expect(editor.value).toBe("abc|def");
  });

  test("moveHome, moveEnd, deleteWordLeft, clearLine, killToEnd", () => {
    const editor = new MultiLineEditor();
    editor.insertText("alpha beta gamma   ");
    editor.deleteWordLeft();
    expect(editor.value).toBe("alpha beta ");
    editor.deleteWordLeft();
    expect(editor.value).toBe("alpha ");

    editor.insertText("delta\nsecond line\nthird");
    editor.moveUp(); // on "second line"
    editor.moveHome();
    editor.moveRight();
    editor.moveRight();
    editor.moveRight();
    editor.killToEnd();
    expect(editor.value).toBe("alpha delta\nsec\nthird");

    // killToEnd at EOL joins the next line.
    editor.killToEnd();
    expect(editor.value).toBe("alpha delta\nsecthird");

    editor.moveEnd();
    editor.insertText("!");
    expect(editor.value).toBe("alpha delta\nsecthird!");

    editor.clearLine();
    expect(editor.value).toBe("alpha delta\n");
  });

  test("moveUp/moveDown navigate across lines and into/out of history preserving savedDraft", () => {
    const editor = new MultiLineEditor();
    expect(editor.submit()).toBe("");
    editor.insertText("first");
    expect(editor.submit()).toBe("first");
    editor.insertText("second\nline");
    expect(editor.submit()).toBe("second\nline");
    // Consecutive duplicate is deduplicated.
    editor.insertText("  second\nline  ");
    expect(editor.submit()).toBe("second\nline");
    expect(editor.isEmpty).toBe(true);

    // Type a draft, then step up into history.
    editor.insertText("my draft");
    editor.moveUp(); // newest history: "second\nline" (cursor on line 1)
    expect(editor.value).toBe("second\nline");
    editor.moveUp(); // moves to line 0 inside "second\nline"
    expect(editor.value).toBe("second\nline");
    editor.moveUp(); // older history: "first"
    expect(editor.value).toBe("first");
    editor.moveUp(); // stays at oldest
    expect(editor.value).toBe("first");

    // Step down back to newest history, across its lines, and back to savedDraft.
    editor.moveDown();
    expect(editor.value).toBe("second\nline");
    editor.moveDown();
    expect(editor.value).toBe("second\nline");
    editor.moveDown();
    expect(editor.value).toBe("my draft");
  });

  test("moveUp/moveDown clamp cursor column on shorter lines", () => {
    const editor = new MultiLineEditor();
    editor.setValue("abcdef\nhi\n123456");
    editor.moveHome();
    for (let i = 0; i < 5; i += 1) editor.moveRight(); // col 5 on line 2
    editor.moveUp(); // line 1 ("hi") clamps to col 2
    editor.insertText("!");
    expect(editor.value).toBe("abcdef\nhi!\n123456");
  });

  test("renderViewport wraps Cyrillic and wide emoji without splitting and scrolls vertically", () => {
    const editor = new MultiLineEditor();
    // Width 4: "ab" (2) + "🚀" (2) = 4, then "Я" (1) wraps to row 1.
    editor.insertText("ab🚀Я");
    const v1 = editor.renderViewport(4, 3);
    expect(v1.rows).toEqual(["ab🚀", "Я"]);
    expect(v1.cursorRow).toBe(1);
    expect(v1.cursorCol).toBe(1);
    expect(v1.totalWrappedRows).toBe(2);

    // Wide char must not overflow a row that only has 1 column left.
    editor.setValue("abc🚀z");
    const v2 = editor.renderViewport(4, 3);
    expect(v2.rows).toEqual(["abc", "🚀z"]);
    expect(v2.cursorRow).toBe(1);
    expect(v2.cursorCol).toBe(3);
    expect(v2.totalWrappedRows).toBe(2);

    // Cursor directly before the wrapped wide char sits at row 1, col 0.
    editor.moveLeft(); // before z
    editor.moveLeft(); // before 🚀
    const v3 = editor.renderViewport(4, 3);
    expect(v3.cursorRow).toBe(1);
    expect(v3.cursorCol).toBe(0);

    // Vertical scrolling keeps cursorRow inside [0, maxRows - 1].
    editor.setValue("r0\nr1\nr2\nr3\nr4");
    const bottom = editor.renderViewport(10, 3);
    expect(bottom.totalWrappedRows).toBe(5);
    expect(bottom.rows).toEqual(["r2", "r3", "r4"]);
    expect(bottom.cursorRow).toBe(2);
    expect(bottom.cursorCol).toBe(2);

    editor.moveUp();
    editor.moveUp();
    editor.moveUp();
    editor.moveUp(); // cursor on r0
    const top = editor.renderViewport(10, 3);
    expect(top.rows).toEqual(["r0", "r1", "r2"]);
    expect(top.cursorRow).toBe(0);
    expect(top.cursorCol).toBe(2);
  });

  test("renderViewport keeps combining marks on the same row as their base char", () => {
    const editor = new MultiLineEditor();
    editor.insertText("e\u0301x");
    const vp = editor.renderViewport(1, 5);
    expect(vp.rows).toEqual(["e\u0301", "x"]);
    expect(vp.cursorRow).toBe(1);
    expect(vp.cursorCol).toBe(1);
  });
});

describe("createKeyParser", () => {
  test("parses bracketed paste split across chunks and normalizes CRLF/CR", () => {
    const { keys, parser } = collectKeys();
    const first = PASTE_START.slice(0, 3);
    const second = PASTE_START.slice(3) + "line1\r\nline2\rline3" + PASTE_END.slice(0, 4);
    const third = PASTE_END.slice(4) + "ok";

    parser.feed(first);
    expect(keys).toEqual([]);
    parser.feed(second);
    expect(keys).toEqual([]);
    parser.feed(third);
    expect(keys).toEqual([
      { type: "paste", text: "line1\nline2\nline3" },
      { type: "text", text: "ok" },
    ]);
    parser.dispose();
  });

  test("decodes split multi-byte UTF-8 Cyrillic buffers cleanly", () => {
    const { keys, parser } = collectKeys();
    const bytes = Buffer.from("Привет", "utf8");
    // Split directly inside multi-byte characters.
    parser.feed(bytes.subarray(0, 1));
    parser.feed(bytes.subarray(1, 3));
    parser.feed(bytes.subarray(3));
    expect(keys).toEqual([
      { type: "text", text: "П" },
      { type: "text", text: "ривет" },
    ]);
    parser.dispose();
  });

  test("parses enter, newline variants, backspace, delete, tab", () => {
    const { keys, parser } = collectKeys();
    parser.feed("\r");
    parser.feed("\x1b\r");
    parser.feed("\x1b[13;2u");
    parser.feed("\x1b[27;2;13~");
    parser.feed("\n");
    parser.feed("\x7f\x08");
    parser.feed("\x1b[3~");
    parser.feed("\t");

    expect(keys).toEqual([
      { type: "enter" },
      { type: "newline" },
      { type: "newline" },
      { type: "newline" },
      { type: "newline" },
      { type: "backspace" },
      { type: "backspace" },
      { type: "delete" },
      { type: "tab" },
    ]);
    parser.dispose();
  });

  test("parses arrows, Home, End, PgUp, PgDn (CSI and SS3)", () => {
    const { keys, parser } = collectKeys();
    parser.feed("\x1b[A\x1b[B\x1b[C\x1b[D");
    parser.feed("\x1bOA\x1bOB\x1bOC\x1bOD");
    parser.feed("\x1b[H\x1bOH\x1b[1~\x1b[7~");
    parser.feed("\x1b[F\x1bOF\x1b[4~\x1b[8~");
    parser.feed("\x1b[5~\x1b[6~");

    expect(keys).toEqual([
      { type: "up" },
      { type: "down" },
      { type: "right" },
      { type: "left" },
      { type: "up" },
      { type: "down" },
      { type: "right" },
      { type: "left" },
      { type: "home" },
      { type: "home" },
      { type: "home" },
      { type: "home" },
      { type: "end" },
      { type: "end" },
      { type: "end" },
      { type: "end" },
      { type: "page_up" },
      { type: "page_down" },
    ]);
    parser.dispose();
  });

  test("parses Ctrl+A/C/D/E/K/L/U/W and Alt+Y/N/Up/Down", () => {
    const { keys, parser } = collectKeys();
    parser.feed("\x01\x03\x04\x05\x0b\x0c\x15\x17");
    parser.feed("\x1by\x1bY\x1bn\x1bN\x1b[1;3A\x1b[1;3B");

    expect(keys).toEqual([
      { type: "ctrl", key: "a" },
      { type: "ctrl", key: "c" },
      { type: "ctrl", key: "d" },
      { type: "ctrl", key: "e" },
      { type: "ctrl", key: "k" },
      { type: "ctrl", key: "l" },
      { type: "ctrl", key: "u" },
      { type: "ctrl", key: "w" },
      { type: "alt", key: "y" },
      { type: "alt", key: "y" },
      { type: "alt", key: "n" },
      { type: "alt", key: "n" },
      { type: "alt", key: "up" },
      { type: "alt", key: "down" },
    ]);
    parser.dispose();
  });

  test("flushes lone ESC after escapeFlushMs and ignores unknown CSI sequences", async () => {
    const { keys, parser } = collectKeys({ escapeFlushMs: 15 });
    parser.feed("\x1b");
    expect(keys).toEqual([]);
    await sleep(40);
    expect(keys).toEqual([{ type: "escape" }]);

    // Split arrow sequence arriving before escapeFlushMs must NOT emit escape.
    parser.feed("\x1b");
    await sleep(2);
    parser.feed("[A");
    await sleep(30);
    expect(keys).toEqual([{ type: "escape" }, { type: "up" }]);

    // Unknown CSI sequences emit nothing (no raw garbage as text).
    parser.feed("\x1b[1;5Z\x1b[999~hi");
    expect(keys).toEqual([
      { type: "escape" },
      { type: "up" },
      { type: "text", text: "hi" },
    ]);

    // Dispose cancels pending escape flush.
    parser.feed("\x1b");
    parser.dispose();
    await sleep(40);
    expect(keys).toEqual([
      { type: "escape" },
      { type: "up" },
      { type: "text", text: "hi" },
    ]);
  });

  test("parses Kitty CSI u sequences and Ctrl+O", () => {
    const { keys, parser } = collectKeys();
    parser.feed("\x0f");
    parser.feed("\x1b[13;2u\x1b[13;3u\x1b[13;5u\x1b[106;5u");
    parser.feed("\x1b[13u\x1b[27u\x1b[9u\x1b[127u");
    parser.feed("\x1b[97;5u\x1b[99;5u\x1b[100;5u\x1b[101;5u\x1b[107;5u\x1b[108;5u\x1b[111;5u\x1b[117;5u\x1b[119;5u");
    parser.feed("\x1b[121;3u\x1b[121;4u\x1b[110;3u\x1b[110;4u");
    parser.feed("\x1b[27;5;13~");

    expect(keys).toEqual([
      { type: "ctrl", key: "o" },
      { type: "newline" },
      { type: "newline" },
      { type: "newline" },
      { type: "newline" },
      { type: "enter" },
      { type: "escape" },
      { type: "tab" },
      { type: "backspace" },
      { type: "ctrl", key: "a" },
      { type: "ctrl", key: "c" },
      { type: "ctrl", key: "d" },
      { type: "ctrl", key: "e" },
      { type: "ctrl", key: "k" },
      { type: "ctrl", key: "l" },
      { type: "ctrl", key: "o" },
      { type: "ctrl", key: "u" },
      { type: "ctrl", key: "w" },
      { type: "alt", key: "y" },
      { type: "alt", key: "y" },
      { type: "alt", key: "n" },
      { type: "alt", key: "n" },
      { type: "newline" },
    ]);
    parser.dispose();
  });

  test("charBeforeCursor and trailingBackslashesBeforeCursor track characters left of cursor", () => {
    const editor = new MultiLineEditor();
    expect(editor.charBeforeCursor()).toBe("");
    expect(editor.trailingBackslashesBeforeCursor()).toBe(0);
    editor.insertText("echo hi\\");
    expect(editor.charBeforeCursor()).toBe("\\");
    expect(editor.trailingBackslashesBeforeCursor()).toBe(1);
    editor.insertText("\\");
    expect(editor.trailingBackslashesBeforeCursor()).toBe(2);
    editor.insertText("\\");
    expect(editor.trailingBackslashesBeforeCursor()).toBe(3);
    editor.moveLeft();
    editor.moveLeft();
    editor.moveLeft();
    expect(editor.charBeforeCursor()).toBe("i");
    expect(editor.trailingBackslashesBeforeCursor()).toBe(0);
    editor.moveHome();
    expect(editor.charBeforeCursor()).toBe("");
    expect(editor.trailingBackslashesBeforeCursor()).toBe(0);
  });

  test("manual flush emits lone ESC and drops incomplete CSI without garbage", () => {
    const { keys, parser } = collectKeys({ escapeFlushMs: 1000 });
    parser.feed("\x1b");
    parser.flush();
    expect(keys).toEqual([{ type: "escape" }]);

    parser.feed("\x1b[20");
    parser.flush();
    expect(keys).toEqual([{ type: "escape" }]);
    parser.dispose();
  });

  test("handles Kitty modifier 1, event-type press suffixes, and Cyrillic Ctrl+К", () => {
    const { keys, parser } = collectKeys();
    parser.feed("\x1b[13;1:1u");
    parser.feed("\x1b[1;1A");
    parser.feed("\x1b[1;1:1A");
    parser.feed("\x1b[1;1:3A");
    parser.feed("\x1b[1;1B");
    parser.feed("\x1b[1;1C");
    parser.feed("\x1b[1;1D");
    parser.feed("\x1b[1;1H");
    parser.feed("\x1b[1;1F");
    parser.feed("\x1b[1082;5u");
    expect(keys).toEqual([
      { type: "enter" },
      { type: "up" },
      { type: "up" },
      { type: "down" },
      { type: "right" },
      { type: "left" },
      { type: "home" },
      { type: "end" },
      { type: "ctrl", key: "r" },
    ]);
    parser.dispose();
  });

  test("handles Kitty lock bits, keypad Enter, uppercase Cyrillic, Alt+Backspace, and modifyOtherKeys lock bits", () => {
    const { keys, parser } = collectKeys();
    parser.feed("\x1b[13;65u"); // Enter + CapsLock
    parser.feed("\x1b[13;66u"); // Shift+Enter + CapsLock
    parser.feed("\x1b[1;65A"); // Up + CapsLock
    parser.feed("\x1b[1;129B"); // Down + NumLock
    parser.feed("\x1b[114;69u"); // Ctrl+R + CapsLock
    parser.feed("\x1b[57414u"); // Keypad Enter
    parser.feed("\x1b[57414;2u"); // Shift + Keypad Enter
    parser.feed("\x1b[1050;5u"); // Uppercase Cyrillic Ctrl+К
    parser.feed("\x1b[1086;5u"); // Cyrillic Ctrl+О -> newline (Ctrl+J)
    parser.feed("\x1b[1085;3u"); // Cyrillic Alt+Н -> alt+y
    parser.feed("\x1b[1090;3u"); // Cyrillic Alt+Т -> alt+n
    parser.feed("\x1b\x7f"); // Alt+Backspace -> ctrl+w
    parser.feed("\x1b[127;3u"); // Kitty Alt+Backspace -> ctrl+w
    parser.feed("\x1b[127;2u"); // Kitty Shift+Backspace -> backspace
    parser.feed("\x1b[27;66;13~"); // modifyOtherKeys Shift+Enter + CapsLock
    expect(keys).toEqual([
      { type: "enter" },
      { type: "newline" },
      { type: "up" },
      { type: "down" },
      { type: "ctrl", key: "r" },
      { type: "enter" },
      { type: "newline" },
      { type: "ctrl", key: "r" },
      { type: "newline" },
      { type: "alt", key: "y" },
      { type: "alt", key: "n" },
      { type: "ctrl", key: "w" },
      { type: "ctrl", key: "w" },
      { type: "backspace" },
      { type: "newline" },
    ]);
    parser.dispose();
  });

  test("counts VS16 emoji sequences as width 2 and expands tabs in MultiLineEditor.renderViewport", () => {
    expect(stringDisplayWidth("⚠️")).toBe(2);
    expect(stringDisplayWidth("▶️")).toBe(2);
    expect(stringDisplayWidth("a⚠️b")).toBe(4);

    const editor = new MultiLineEditor();
    editor.insertText("a\tb");
    const vp = editor.renderViewport(20, 4);
    expect(vp.rows).toEqual(["a  b"]);
    expect(vp.rows[0]).not.toContain("\t");
    expect(vp.cursorRow).toBe(0);
    expect(vp.cursorCol).toBe(4);
  });
});
