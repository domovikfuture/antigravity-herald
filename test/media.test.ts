// Media helpers (chat-ops spec §3): parseMediaDirectives, the image table,
// attachment metadata, size checks and the persisted `📎` lines.

import { describe, expect, test } from "bun:test";
import { chmodSync, closeSync, ftruncateSync, mkdtempSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HARD_MAX_ATTACHMENT_BYTES,
  MAX_IMAGE_PROMPT_BYTES,
  attachmentLines,
  buildAttachmentNotice,
  checkDeliverableFile,
  describeAttachment,
  formatBytes,
  guessMime,
  imageMimeForPath,
  isImagePath,
  parseMediaDirectives,
  renderStoredContent,
} from "../src/media";

function tempFile(name: string, bytes: number): string {
  const dir = mkdtempSync(path.join(tmpdir(), "media-"));
  const filePath = path.join(dir, name);
  writeFileSync(filePath, Buffer.alloc(bytes, 1));
  return filePath;
}

describe("parseMediaDirectives", () => {
  test("returns the text untouched and no files when there is no directive", () => {
    const text = "Here is the summary.\nSecond line.";
    expect(parseMediaDirectives(text)).toEqual({ text, files: [] });
  });

  test("removes a valid directive line and returns the absolute path", () => {
    const file = tempFile("shot.png", 10);
    const result = parseMediaDirectives(`Here you go.\nMEDIA:${file}`);
    expect(result).toEqual({ text: "Here you go.", files: [file] });
  });

  test("collects several files in order and keeps the text between them", () => {
    const a = tempFile("a.png", 1);
    const b = tempFile("b.pdf", 1);
    const result = parseMediaDirectives(`Intro\nMEDIA:${a}\nMiddle\nMEDIA:${b}\nOutro`);
    expect(result.text).toBe("Intro\nMiddle\nOutro");
    expect(result.files).toEqual([a, b]);
  });

  test("ignores anything after the path on the line", () => {
    const file = tempFile("shot.png", 1);
    const result = parseMediaDirectives(`MEDIA:${file} (screenshot of the fix)`);
    expect(result).toEqual({ text: "", files: [file] });
  });

  test("rejects a relative path and leaves the line in the text", () => {
    const text = "MEDIA:relative/shot.png";
    expect(parseMediaDirectives(text)).toEqual({ text, files: [] });
  });

  test("rejects a missing file and leaves the line in the text", () => {
    const text = "MEDIA:/nonexistent/dir/shot.png";
    expect(parseMediaDirectives(text)).toEqual({ text, files: [] });
  });

  test("rejects a directory and leaves the line in the text", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "media-dir-"));
    const text = `MEDIA:${dir}`;
    expect(parseMediaDirectives(text)).toEqual({ text, files: [] });
  });

  test("rejects an oversized file (option, then hard cap)", () => {
    const file = tempFile("big.bin", 2000);
    const kept = parseMediaDirectives(`MEDIA:${file}`, { maxBytes: 1000 });
    expect(kept).toEqual({ text: `MEDIA:${file}`, files: [] });
    // A configured limit above the Bot API ceiling is clamped to the ceiling:
    // a small file still passes, a sparse file above the ceiling never does.
    expect(parseMediaDirectives(`MEDIA:${file}`, { maxBytes: HARD_MAX_ATTACHMENT_BYTES + 1 }).files)
      .toEqual([file]);
    const dir = path.dirname(file);
    const huge = path.join(dir, "huge.bin");
    const fd = openSync(huge, "w");
    ftruncateSync(fd, HARD_MAX_ATTACHMENT_BYTES + 1);
    closeSync(fd);
    expect(parseMediaDirectives(`MEDIA:${huge}`, { maxBytes: Number.MAX_SAFE_INTEGER }).files).toEqual([]);
  });

  test("lowercase media:, inline mentions and lookalikes are left alone", () => {
    const file = tempFile("shot.png", 1);
    const text = `media:${file}\nSee MEDIA:${file} below\nNOTMEDIA:${file}\n  MEDIA:${file}`;
    expect(parseMediaDirectives(text)).toEqual({ text, files: [] });
  });

  test("does not touch directive-like text that is not at line start", () => {
    const text = "prefix MEDIA:/etc/hosts";
    expect(parseMediaDirectives(text)).toEqual({ text, files: [] });
  });
});

describe("image table", () => {
  test("maps image extensions case-insensitively", () => {
    expect(imageMimeForPath("/a/b.PNG")).toBe("image/png");
    expect(imageMimeForPath("/a/b.jpeg")).toBe("image/jpeg");
    expect(imageMimeForPath("/a/b.jpg")).toBe("image/jpeg");
    expect(imageMimeForPath("/a/b.gif")).toBe("image/gif");
    expect(imageMimeForPath("/a/b.webp")).toBe("image/webp");
  });

  test("returns null for non-image extensions", () => {
    expect(imageMimeForPath("/a/b.pdf")).toBeNull();
    expect(imageMimeForPath("/a/b")).toBeNull();
    expect(imageMimeForPath("/a/b.txt")).toBeNull();
  });

  test("isImagePath and guessMime", () => {
    expect(isImagePath("/x/y.png")).toBe(true);
    expect(isImagePath("/x/y.zip")).toBe(false);
    expect(guessMime("/x/y.jpg")).toBe("image/jpeg");
    expect(guessMime("/x/y.weird")).toBe("application/octet-stream");
  });
});

describe("attachments", () => {
  test("describeAttachment reports kind, mime, bytes and name", () => {
    const image = tempFile("photo.JPG", 512);
    expect(describeAttachment(image)).toEqual({
      path: image,
      kind: "image",
      mimeType: "image/jpeg",
      bytes: 512,
      name: "photo.JPG",
    });
    const doc = tempFile("report.pdf", 10);
    expect(describeAttachment(doc)?.kind).toBe("document");
    expect(describeAttachment("/nonexistent/file.txt")).toBeNull();
  });

  test("formatBytes uses B, KB and MB", () => {
    expect(formatBytes(45)).toBe("45 B");
    expect(formatBytes(123 * 1024)).toBe("123 KB");
    expect(formatBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(formatBytes(20 * 1024 * 1024)).toBe("20 MB");
  });

  test("checkDeliverableFile: ok, missing, directory, too large, unreadable", () => {
    const file = tempFile("ok.txt", 100);
    expect(checkDeliverableFile(file, 1000)).toEqual({ ok: true, bytes: 100 });
    expect(checkDeliverableFile(file, 99)).toMatchObject({ ok: false });
    expect(checkDeliverableFile("/nonexistent/x", 1000)).toMatchObject({ ok: false });
    const dir = mkdtempSync(path.join(tmpdir(), "media-chk-"));
    expect(checkDeliverableFile(dir, 1000)).toMatchObject({ ok: false });
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      // A file inside an unreadable directory: stat() itself fails with EACCES.
      const restricted = path.join(path.dirname(file), "restricted");
      mkdirSync(restricted);
      const inner = path.join(restricted, "secret.txt");
      writeFileSync(inner, Buffer.alloc(1));
      chmodSync(restricted, 0o000);
      try {
        expect(checkDeliverableFile(inner, 1000)).toMatchObject({ ok: false });
      } finally {
        chmodSync(restricted, 0o700);
      }
    }
    void file;
  });

  test("attachmentLines, renderStoredContent and buildAttachmentNotice", () => {
    expect(attachmentLines(["/a.png", "/b.pdf"])).toBe("📎 /a.png\n📎 /b.pdf");
    expect(renderStoredContent("Done.", ["/a.png"])).toBe("Done.\n📎 /a.png");
    expect(renderStoredContent("", ["/a.png"])).toBe("📎 /a.png");
    expect(renderStoredContent("Done.", [])).toBe("Done.");
    const image = tempFile("shot.png", 2048);
    const notice = buildAttachmentNotice([
      { path: image, kind: "image", mimeType: "image/png", bytes: 2048, name: "shot.png" },
    ]);
    expect(notice).toBe(
      `Attachments saved to disk (open them with your file tools):\n- ${image} (image/png, 2 KB)`,
    );
    expect(buildAttachmentNotice([])).toBe("");
    expect(MAX_IMAGE_PROMPT_BYTES).toBe(5 * 1024 * 1024);
  });
});
