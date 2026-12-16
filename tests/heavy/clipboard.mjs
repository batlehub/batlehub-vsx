#!/usr/bin/env node
// The browser half of the `clipboard` phase of tests/heavy/view.sh:
// che-clipboard's "Paste File or Image into Terminal" in a real VS Code web
// build. The keybinding opens the webview from a focused terminal; a paste
// and a drop are dispatched in the webview's own frame, carrying real File
// objects, which is what the browser hands the page on Ctrl+V or a drop; the
// paths typed into the terminal are read off the DOM.
//
//   node clipboard.mjs --url <workbench> --shots <dir> --cdp <http://host:port>
//
// Phases, one JSON line each:
//   pasted   an image pasted: the webview closed, the terminal's rows
//   dropped  a file with a space in its name dropped: the terminal's rows
//
// Why synthetic events: the sidecar's browser has no OS clipboard to put an
// image on, and CDP cannot drag from outside the page. Everything after the
// event (bytes over postMessage, the write in the pod, sendText) is real.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "..", "..", "extensions", "batlehub-vsx", "package.json"));
const puppeteer = require("puppeteer-core");

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
for (const k of ["url", "shots", "cdp"])
  if (!args[k]) {
    console.error(`missing --${k}`);
    process.exit(2);
  }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => console.log(JSON.stringify(o));
let shot = 0;
const snap = (page, name) =>
  page.screenshot({ path: path.join(args.shots, `${String(++shot).padStart(2, "0")}-clipboard-${name}.png`) }).catch(() => {});

async function settle(fn, ok, timeout, every = 500) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    last = await fn();
    if (ok(last)) return { value: last, ms: Date.now() - t0 };
    await sleep(every);
  }
  return { value: last, ms: Date.now() - t0, timedOut: true };
}

async function runCommand(page, title) {
  await page.keyboard.press("F1");
  const input = await page.waitForSelector(".quick-input-widget input", { timeout: 20000 });
  await input.focus();
  await page.keyboard.type(`>${title}`);
  await sleep(1200);
  await page.keyboard.press("Enter");
  await sleep(1500);
}

async function dismissDialogs(page) {
  for (const b of await page.$$(".monaco-dialog-box .dialog-buttons .monaco-button, .monaco-dialog-box .dialog-buttons a")) {
    if (/^(Yes|Trust|OK)/.test((await b.evaluate((e) => e.textContent)).trim())) {
      await b.click();
      await sleep(800);
    }
  }
}

const termRows = (page) =>
  page
    .$$eval(".part.panel .xterm-rows > div", (els) => els.map((e) => e.innerText.replace(/ /g, " ").trimEnd()).filter(Boolean))
    .catch(() => []);

/**
 * The webview's inner frame: the one that has our paste zone. Through
 * `evaluate`, not `f.$`: VS Code writes the page into a frame that already
 * exists, and puppeteer's query world stays on the blank document before it.
 */
const pasteFrame = async (page) => {
  for (const f of page.frames()) if (await f.evaluate(() => !!document.getElementById("zone")).catch(() => false)) return f;
  return null;
};

/**
 * Focus the terminal and press the keybinding, then wait for the webview. The
 * palette is the fallback, so a keybinding that went to the shell is reported
 * as `key: false` rather than as a missing webview.
 */
async function open(page) {
  await (await page.waitForSelector(".part.panel .xterm-screen", { timeout: 30000 })).click();
  await sleep(500);
  await page.keyboard.down("Control");
  await page.keyboard.down("Alt");
  await page.keyboard.press("v");
  await page.keyboard.up("Alt");
  await page.keyboard.up("Control");
  const viaKey = (await settle(() => pasteFrame(page), (f) => !!f, 8000)).value;
  if (viaKey) return { frame: viaKey, key: true };
  await runCommand(page, "Che Clipboard: Paste File or Image into Terminal");
  return { frame: (await settle(() => pasteFrame(page), (f) => !!f, 30000)).value, key: false };
}

/** Dispatch `kind` (paste or drop) in the webview with one file of `bytes`. */
const fire = (frame, kind, name, type, bytes) =>
  frame.evaluate(
    (kind, name, type, bytes) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], name, { type }));
      const e =
        kind === "paste"
          ? new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
          : new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
      document.getElementById("zone").dispatchEvent(e);
    },
    kind,
    name,
    type,
    bytes,
  );

const browser = await puppeteer.connect({ browserURL: args.cdp });
const ctx = await browser.createBrowserContext();
const page = await ctx.newPage();
await page.setViewport({ width: 1360, height: 900 });

try {
  await page.goto(args.url, { waitUntil: "load", timeout: 60000 });
  await page.waitForSelector(".monaco-workbench", { timeout: 60000 });
  await sleep(4000);
  await runCommand(page, "Terminal: Create New Terminal");
  // Workspace trust asks before the first terminal, whatever the setting says.
  await dismissDialogs(page);
  // A prompt, so the shell is up before anything is typed into it.
  await settle(() => termRows(page), (r) => r.length > 0, 30000);

  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
  let { frame, key } = await open(page);
  await snap(page, "webview");
  if (frame) await fire(frame, "paste", "image.png", "image/png", PNG);
  const pasted = await settle(() => termRows(page), (r) => r.some((l) => /-image\.png/.test(l)), 30000);
  await sleep(800);
  await snap(page, "pasted");
  emit({ phase: "pasted", key, webview: !!frame, closed: !(await pasteFrame(page)), rows: pasted.value, bytes: PNG, timedOut: !!pasted.timedOut });

  // Clear the line the first path sits on, so the second is read alone.
  await page.keyboard.down("Control");
  await page.keyboard.press("c");
  await page.keyboard.up("Control");
  await sleep(800);
  const TXT = [...Buffer.from("dropped\n")];
  ({ frame, key } = await open(page));
  if (frame) await fire(frame, "drop", "my notes.txt", "text/plain", TXT);
  const dropped = await settle(() => termRows(page), (r) => r.some((l) => /-my_notes\.txt/.test(l)), 30000);
  await sleep(800);
  await snap(page, "dropped");
  emit({ phase: "dropped", key, webview: !!frame, closed: !(await pasteFrame(page)), rows: dropped.value, bytes: TXT, timedOut: !!dropped.timedOut });
} finally {
  await page.close().catch(() => {});
  await ctx.close().catch(() => {});
  browser.disconnect();
}
