// Unit tests for src/channels/tui-images.ts (protocol detection, pasted file
// path extraction, Markdown image extraction, and Kitty/iTerm2 encoding).

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectImageProtocol,
  encodeIterm2Image,
  encodeKittyPngImage,
  extractLocalImagePathsFromMarkdown,
  extractPastedFilePaths,
  renderInlineTerminalImage,
} from "../src/channels/tui-images";

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-tui-img-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("detectImageProtocol", () => {
  test("respects HERALD_TUI_IMAGES override", () => {
    expect(detectImageProtocol({ HERALD_TUI_IMAGES: "kitty" }, false)).toBe("kitty");
    expect(detectImageProtocol({ HERALD_TUI_IMAGES: "iterm2", NO_COLOR: "1" }, false)).toBe("iterm2");
    expect(detectImageProtocol({ HERALD_TUI_IMAGES: "none", TERM_PROGRAM: "ghostty" }, true)).toBe("none");
  });

  test("returns none when not a TTY, NO_COLOR is set, or TERM=dumb", () => {
    expect(detectImageProtocol({ TERM_PROGRAM: "ghostty" }, false)).toBe("none");
    expect(detectImageProtocol({ TERM_PROGRAM: "ghostty", NO_COLOR: "1" }, true)).toBe("none");
    expect(detectImageProtocol({ TERM_PROGRAM: "iTerm.app", TERM: "dumb" }, true)).toBe("none");
  });

  test("detects Kitty graphics terminals", () => {
    expect(detectImageProtocol({ KITTY_WINDOW_ID: "1" }, true)).toBe("kitty");
    expect(detectImageProtocol({ TERM: "xterm-kitty" }, true)).toBe("kitty");
    expect(detectImageProtocol({ TERM_PROGRAM: "ghostty" }, true)).toBe("kitty");
    expect(detectImageProtocol({ GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty.app" }, true)).toBe("kitty");
    expect(detectImageProtocol({ KONSOLE_VERSION: "240100" }, true)).toBe("kitty");
  });

  test("detects iTerm2 inline image terminals", () => {
    expect(detectImageProtocol({ TERM_PROGRAM: "iTerm.app" }, true)).toBe("iterm2");
    expect(detectImageProtocol({ TERM_PROGRAM: "WezTerm" }, true)).toBe("iterm2");
    expect(detectImageProtocol({ TERM_PROGRAM: "WarpTerminal" }, true)).toBe("iterm2");
    expect(detectImageProtocol({ TERM_PROGRAM: "vscode" }, true)).toBe("iterm2");
    expect(detectImageProtocol({ LC_TERMINAL: "iTerm2" }, true)).toBe("iterm2");
    expect(detectImageProtocol({ TERM: "xterm-256color" }, true)).toBe("none");
  });
});

describe("extractPastedFilePaths", () => {
  test("extracts single, quoted, backslash-escaped, file://, and multiple existing files", () => {
    const dir = makeTempDir();
    const img1 = join(dir, "shot one.png");
    const img2 = join(dir, "shot-two.png");
    writeFileSync(img1, TINY_PNG);
    writeFileSync(img2, TINY_PNG);

    expect(extractPastedFilePaths(img1)).toEqual([img1]);
    expect(extractPastedFilePaths(`'${img1}'`)).toEqual([img1]);
    expect(extractPastedFilePaths(`"${img1}"`)).toEqual([img1]);
    expect(extractPastedFilePaths(img1.replace(/ /g, "\\ "))).toEqual([img1]);
    expect(extractPastedFilePaths(`file://${encodeURI(img1)}`)).toEqual([img1]);
    expect(extractPastedFilePaths(`"${img1}" ${img2} "${img1}"`)).toEqual([img1, img2]);
  });

  test("returns empty for regular prose, missing files, or mixed prose + path", () => {
    const dir = makeTempDir();
    const img = join(dir, "ok.png");
    writeFileSync(img, TINY_PNG);

    expect(extractPastedFilePaths("")).toEqual([]);
    expect(extractPastedFilePaths("hello world")).toEqual([]);
    expect(extractPastedFilePaths("/nonexistent/file-xyz.png")).toEqual([]);
    expect(extractPastedFilePaths(`look at ${img}`)).toEqual([]);
    expect(extractPastedFilePaths(`'unterminated`)).toEqual([]);
    expect(extractPastedFilePaths(`file://%E0%A4%A`)).toEqual([]);
  });
});

describe("extractLocalImagePathsFromMarkdown", () => {
  test("extracts existing local absolute and file:// images only", () => {
    const dir = makeTempDir();
    const img1 = join(dir, "chart.png");
    const img2 = join(dir, "photo.jpg");
    const txt = join(dir, "notes.txt");
    writeFileSync(img1, TINY_PNG);
    writeFileSync(img2, Buffer.from([0xff, 0xd8, 0xff]));
    writeFileSync(txt, "not an image");

    const md = [
      `![chart](${img1})`,
      `![photo](file://${encodeURI(img2)}#view=1)`,
      `![remote](https://example.com/a.png)`,
      `![txt](${txt})`,
      `![dup](${img1})`,
    ].join("\n");

    expect(extractLocalImagePathsFromMarkdown(md)).toEqual([img1, img2]);
  });
});

describe("inline image encoders and renderer", () => {
  test("encodeIterm2Image emits OSC 1337 sequence", () => {
    const seq = encodeIterm2Image(TINY_PNG, "shot.png", 32);
    expect(seq.startsWith("\x1b]1337;File=")).toBe(true);
    expect(seq).toContain(`name=${Buffer.from("shot.png").toString("base64")}`);
    expect(seq).toContain(`size=${TINY_PNG.byteLength}`);
    expect(seq).toContain("width=32");
    expect(seq).toContain("inline=1:");
    expect(seq.endsWith("\x07")).toBe(true);
  });

  test("encodeKittyPngImage emits single-chunk and multi-chunk APC G sequences", () => {
    const single = encodeKittyPngImage(TINY_PNG, 24);
    expect(single.startsWith("\x1b_Gf=100,a=T,q=2,c=24,m=0;")).toBe(true);
    expect(single.endsWith("\x1b\\")).toBe(true);

    const large = Buffer.alloc(6000, 0x42);
    const multi = encodeKittyPngImage(large, 40);
    expect(multi.startsWith("\x1b_Gf=100,a=T,q=2,c=40,m=1;")).toBe(true);
    expect(multi).toContain("\x1b_Gm=0;");
    expect(multi.endsWith("\x1b\\")).toBe(true);
  });

  test("renderInlineTerminalImage handles protocols, transcoding, non-images, and size caps", () => {
    const dir = makeTempDir();
    const png = join(dir, "pic.png");
    const jpg = join(dir, "pic.jpg");
    const txt = join(dir, "readme.txt");
    writeFileSync(png, TINY_PNG);
    writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(txt, "hello");

    expect(renderInlineTerminalImage(png, { protocol: "none", maxCols: 30 })).toBeNull();
    expect(renderInlineTerminalImage(txt, { protocol: "iterm2", maxCols: 30 })).toBeNull();
    expect(renderInlineTerminalImage(png, { protocol: "iterm2", maxCols: 30, maxBytes: 4 })).toBeNull();

    const kittyPng = renderInlineTerminalImage(png, { protocol: "kitty", maxCols: 28 });
    expect(kittyPng).toContain("\x1b_Gf=100,a=T,q=2,c=28,m=0;");

    const kittyJpg = renderInlineTerminalImage(jpg, {
      protocol: "kitty",
      maxCols: 28,
      transcodeToPng: () => TINY_PNG,
    });
    expect(kittyJpg).toContain("\x1b_Gf=100,a=T,q=2,c=28,m=0;");

    const kittyJpgFail = renderInlineTerminalImage(jpg, {
      protocol: "kitty",
      maxCols: 28,
      transcodeToPng: () => null,
    });
    expect(kittyJpgFail).toBeNull();

    const itermJpg = renderInlineTerminalImage(jpg, { protocol: "iterm2", maxCols: 20 });
    expect(itermJpg).toContain("\x1b]1337;File=");
  });
});
