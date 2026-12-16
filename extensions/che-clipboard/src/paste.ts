// Files and images pasted in the browser, landed in the pod. The terminal's
// paste only carries text, and `vscode.env.clipboard` is text only, so the
// bytes come from a webview (the one place that sees `clipboardData.files`)
// and are written here; the terminal gets their paths. Nothing here imports
// vscode, so it is tested as plain Node.
import * as fs from "node:fs";
import * as path from "node:path";
import { sq } from "./shims";

/** One file as the webview posts it. */
export interface Pasted {
  name: string;
  type: string;
  data: ArrayBuffer | Uint8Array;
}

/**
 * A name safe to write: the basename only, shell-hostile characters folded
 * to `_`, an extension from the MIME type when the browser gave none (a
 * screenshot pasted from the clipboard is usually just `image.png`).
 */
export function safeName(name: string, type: string): string {
  let base = path
    .basename(name.replace(/\\/g, "/"))
    .replace(/[^\w.+-]/g, "_")
    .replace(/^\.+/, "");
  if (!base) base = "paste";
  if (!path.extname(base)) {
    const sub = /^[\w-]+\/([\w+.-]+)/.exec(type)?.[1]?.replace(/\+.*/, "");
    if (sub) base += `.${sub === "jpeg" ? "jpg" : sub}`;
  }
  return base;
}

/**
 * Write each file under `dir` (created 0700), as `<stamp>-<name>` so two
 * `image.png` never collide, and return the paths, in order.
 */
export function savePastes(dir: string, files: Pasted[], stamp = Date.now()): string[] {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return files.map((f, i) => {
    if (!(f.data instanceof ArrayBuffer || f.data instanceof Uint8Array))
      throw new Error(`no bytes for ${JSON.stringify(f.name)}`);
    const p = path.join(dir, `${stamp}${i ? `-${i}` : ""}-${safeName(f.name, f.type)}`);
    fs.writeFileSync(p, new Uint8Array(f.data), { mode: 0o600 });
    return p;
  });
}

/** What the terminal receives: the paths, shell-quoted, then a space to type on. */
export const terminalText = (paths: string[]): string => paths.map(sq).join(" ") + " ";
