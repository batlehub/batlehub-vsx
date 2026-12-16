import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { safeName, savePastes, terminalText } from "../src/paste";

describe("safeName", () => {
  it("keeps a plain name and takes the basename only", () => {
    expect(safeName("shot.png", "image/png")).toBe("shot.png");
    expect(safeName("../../etc/passwd", "")).toBe("passwd");
    expect(safeName("C:\\Users\\me\\a.txt", "text/plain")).toBe("a.txt");
  });

  it("folds shell-hostile characters and hidden-file dots", () => {
    expect(safeName("my file $(rm).png", "image/png")).toBe("my_file___rm_.png");
    expect(safeName(".bashrc", "")).toBe("bashrc");
  });

  it("adds an extension from the MIME type when there is none", () => {
    expect(safeName("", "image/png")).toBe("paste.png");
    expect(safeName("image", "image/jpeg")).toBe("image.jpg");
    expect(safeName("logo", "image/svg+xml")).toBe("logo.svg");
    expect(safeName("", "")).toBe("paste");
  });
});

describe("savePastes", () => {
  it("writes the bytes, in order, without collisions, private", () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "che-paste-")), "pastes");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const [first, second] = savePastes(
      dir,
      [
        { name: "image.png", type: "image/png", data: png.buffer },
        { name: "image.png", type: "image/png", data: png.subarray(1) },
      ],
      42,
    );
    expect([first, second].map((p) => path.basename(p!))).toEqual([
      "42-image.png",
      "42-1-image.png",
    ]);
    expect([...fs.readFileSync(first!)]).toEqual([...png]);
    expect([...fs.readFileSync(second!)]).toEqual([...png.subarray(1)]);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(first!).mode & 0o777).toBe(0o600);
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it("refuses a file that arrived without its bytes", () => {
    // What a message serialised to JSON would look like: a typed array as an object.
    const bad = { name: "a.png", type: "image/png", data: { 0: 1 } as unknown as Uint8Array };
    expect(() => savePastes(os.tmpdir(), [bad])).toThrow(/no bytes/);
  });
});

describe("terminalText", () => {
  it("is the quoted paths, as one shell word each", () => {
    const text = terminalText(["/tmp/a b.png", "/tmp/it's.png"]);
    expect(text).toBe(`'/tmp/a b.png' '/tmp/it'\\''s.png' `);
    expect(execFileSync("sh", ["-c", `printf '%s\\n' ${text}`], { encoding: "utf8" })).toBe(
      "/tmp/a b.png\n/tmp/it's.png\n",
    );
  });
});
