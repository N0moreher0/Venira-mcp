/**
 * Screen v3 smoke test (Windows only, needs a real desktop).
 *
 * It starts the resident worker, captures the screen, then captures one window by handle - the
 * path that PrintWindow and the minimized restore use - and prints what came back. It is NOT part
 * of `npm run verify`: it needs a screen and it touches the user's windows.
 */
import { execFileSync } from "node:child_process";
import { disposeScreenBackend, inspectScreenUI } from "../tools/screenshot.js";

function firstWindow(): { hwnd: number; title: string } {
  const ps =
    "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 -Property MainWindowHandle, MainWindowTitle | ConvertTo-Json -Compress";
  const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
  const parsed = JSON.parse(out) as { MainWindowHandle: number; MainWindowTitle?: string };
  return { hwnd: Number(parsed.MainWindowHandle), title: String(parsed.MainWindowTitle ?? "") };
}

async function main(): Promise<void> {
  const screen = await inspectScreenUI({ ascii: true, asciiWidth: 60 });
  console.log("screen:", "ok=" + screen.ok, "backend=" + screen.backend, "detector=" + screen.detector, "elements=" + screen.elements.length, "asciiChars=" + (screen.ascii_art ?? "").length, "error=" + (screen.error ?? "none"));
  if (!screen.ok) {
    console.log("SCREEN FAILED");
    process.exit(1);
  }
  const win = firstWindow();
  console.log("target window:", win.hwnd, JSON.stringify(win.title));
  const captured = await inspectScreenUI({ hwnd: win.hwnd, ascii: true, asciiWidth: 60 });
  console.log("window:", "ok=" + captured.ok, "source=" + captured.source, "elements=" + captured.elements.length, "size=" + captured.width + "x" + captured.height, "asciiChars=" + (captured.ascii_art ?? "").length);
  console.log("warnings:", JSON.stringify(captured.warnings ?? []));
  console.log("error:", captured.error ?? "none");
  console.log("smoke-screen-v3: done");
  disposeScreenBackend();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
