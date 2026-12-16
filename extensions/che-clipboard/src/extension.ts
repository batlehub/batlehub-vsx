// A terminal in a Che pod has no clipboard: no X, no Wayland, no pbcopy. The
// editor in the browser has one, and `vscode.env.clipboard` reaches it from
// the extension host. So: listen on a unix socket, put pbcopy, pbpaste and
// xclip shims that talk to it on the terminal's PATH. Files and images do not
// fit that clipboard: a command opens a webview to paste or drop them into,
// writes them in the pod and types their paths into the terminal.
import * as crypto from "node:crypto";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { savePastes, terminalText, type Pasted } from "./paste";
import { serve, writeShims } from "./shims";

let server: net.Server | undefined;

export function activate(context: vscode.ExtensionContext): void {
  if (process.platform === "win32") return;
  // ponytail: one fixed directory per user, so the PATH entry the editor
  // persists never goes stale; a second window on the same host takes the
  // socket over. A per-window directory if that ever matters.
  const dir = path.join(os.tmpdir(), `che-clipboard-${os.userInfo().uid}`);
  const sock = path.join(dir, "clipboard.sock");
  const { LD_LIBRARY_PATH } = process.env;
  writeShims(dir, process.execPath, sock, LD_LIBRARY_PATH ? { LD_LIBRARY_PATH } : {});
  server = serve(sock, vscode.env.clipboard);
  server.on("error", (e) => vscode.window.showErrorMessage(`Che Clipboard: ${e.message}`));
  const env = context.environmentVariableCollection;
  env.description = "pbcopy, pbpaste and xclip backed by the editor's clipboard";
  env.prepend("PATH", dir + path.delimiter);
  context.subscriptions.push(
    vscode.commands.registerCommand("cheClipboard.pasteFiles", () =>
      pasteFiles(path.join(dir, "pastes")),
    ),
  );
}

/**
 * Open the paste webview over the active terminal. Once files arrive they are
 * written under `dir` and their paths typed, not run, into that terminal.
 * ponytail: the pastes are never cleaned up; /tmp of a pod dies with it. A
 * sweep at activation if a long-lived container ever fills up.
 */
function pasteFiles(dir: string): void {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showWarningMessage("Che Clipboard: open a terminal to paste into first.");
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    "cheClipboard.paste",
    `Paste into ${terminal.name}`,
    vscode.ViewColumn.Active,
    { enableScripts: true },
  );
  panel.webview.html = pastePage(
    panel.webview.cspSource,
    crypto.randomBytes(16).toString("base64"),
  );
  panel.webview.onDidReceiveMessage((files: Pasted[]) => {
    try {
      terminal.sendText(terminalText(savePastes(dir, files)), false);
      panel.dispose();
      terminal.show();
    } catch (e) {
      vscode.window.showErrorMessage(
        `Che Clipboard: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  });
}

/**
 * The paste target. A paste or a drop carries the files themselves, no
 * permission prompt; the picker is there for when neither reaches the page.
 */
function pastePage(cspSource: string, nonce: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { display: grid; place-items: center; height: 100vh; margin: 0; font-family: var(--vscode-font-family); color: var(--vscode-foreground); }
  #zone { border: 2px dashed var(--vscode-focusBorder); border-radius: 8px; padding: 2.5em 3em; text-align: center; max-width: 32em; }
  #zone.over { background: var(--vscode-list-hoverBackground); }
  kbd { font-family: var(--vscode-editor-font-family); border: 1px solid var(--vscode-widget-border, currentColor); border-radius: 3px; padding: 0 .3em; }
  #status { color: var(--vscode-descriptionForeground); min-height: 1.4em; }
</style></head>
<body><div id="zone" tabindex="0">
  <p><strong>Paste a file or an image</strong> (<kbd>Ctrl</kbd>+<kbd>V</kbd>) or drop it here.</p>
  <p>Its path is typed into the terminal.</p>
  <p><input id="pick" type="file" multiple></p>
  <p id="status" role="status"></p>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const zone = document.getElementById("zone");
  const status = document.getElementById("status");
  zone.focus();
  async function send(list) {
    const files = [...(list || [])];
    if (!files.length) { status.textContent = "Nothing but text in that paste: paste text in the terminal itself."; return; }
    status.textContent = "Sending " + files.map((f) => f.name || f.type).join(", ") + "…";
    vscode.postMessage(await Promise.all(files.map(async (f) => ({ name: f.name, type: f.type, data: await f.arrayBuffer() }))));
  }
  document.addEventListener("paste", (e) => { e.preventDefault(); send(e.clipboardData && e.clipboardData.files); });
  document.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("over"); });
  document.addEventListener("dragleave", () => zone.classList.remove("over"));
  document.addEventListener("drop", (e) => { e.preventDefault(); zone.classList.remove("over"); send(e.dataTransfer && e.dataTransfer.files); });
  document.getElementById("pick").addEventListener("change", (e) => send(e.target.files));
</script></body></html>`;
}

export function deactivate(): void {
  server?.close();
  server = undefined;
}
