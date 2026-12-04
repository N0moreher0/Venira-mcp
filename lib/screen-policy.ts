/**
 * Approval policy for screen_act. It derives from VENIRA_SECURITY_PROFILE only
 * (no variable of its own) and never blocks an action outright: every action
 * stays available, some need a human approval first.
 *
 *   strict          every screen_act call needs approval
 *   balanced        risky hotkeys, and typing / hotkeys into a terminal window
 *   trusted | off   no approval
 *
 * Terminal detection reads the foreground window title, so it is best-effort.
 */
import { canonicalKey, type ActionCommand } from "../tools/screenshot.js";
import type { SecurityProfile } from "./security-profile.js";

export type ScreenApprovalLevel = "always" | "risky" | "never";

export function screenApprovalLevel(profile: SecurityProfile): ScreenApprovalLevel {
  if (profile === "strict") return "always";
  return profile === "balanced" ? "risky" : "never";
}

const RISKY_COMBOS = [
  ["meta"],
  ["meta", "r"],
  ["meta", "x"],
  ["meta", "l"],
  ["alt", "f4"],
  ["alt", "f2"],
  ["ctrl", "alt", "delete"],
  ["ctrl", "alt", "t"],
  ["ctrl", "shift", "escape"],
  ["shift", "delete"],
  ["meta", "q"],
];

const comboId = (keys: string[]): string => keys.map((k) => canonicalKey(k)).sort().join("+");
const RISKY = new Set(RISKY_COMBOS.map(comboId));

const TERMINAL_TITLE =
  /powershell|pwsh|command prompt|cmd\.exe|windows terminal|\bterminal\b|\bbash\b|\bzsh\b|konsole|iterm|alacritty|kitty|wezterm|mingw|\bwsl\b/i;

/** Why one action is risky given the focused window, or null. */
export function riskOfAction(action: ActionCommand, foregroundTitle = ""): string | null {
  if (action.type === "hotkey" && RISKY.has(comboId(action.keys))) {
    return "hotkey " + action.keys.join("+") + " can launch, close or lock things";
  }
  if ((action.type === "type" || action.type === "hotkey") && TERMINAL_TITLE.test(foregroundTitle)) {
    return "keyboard input into a terminal window (" + foregroundTitle.slice(0, 80) + ")";
  }
  return null;
}

/** Reason to ask before anything runs, or null. */
export function preflightReason(level: ScreenApprovalLevel, actions: ActionCommand[]): string | null {
  if (level === "never") return null;
  if (level === "always") return "the strict security profile approves every screen_act call.";
  for (const action of actions) {
    const risk = riskOfAction(action);
    if (risk) return risk + ".";
  }
  return null;
}
