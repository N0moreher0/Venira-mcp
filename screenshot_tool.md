# screen_inspect / screen_act

Look at the host screen and control it. Zero npm packages; the engine is tools/screenshot.ts.

## Platforms
- Windows: a resident PowerShell worker.
- macOS: screencapture + osascript.
- Linux: grim/maim/scrot/import + xdotool/ydotool.
A missing OS helper returns [screen_unsupported].

## Tools
- screen_inspect: capture, then return numbered UI elements (a11y or edge detection) and a marked JPEG. include_image=false returns the map without the image (cheaper for repeated checks); crop_box / max_output_width / jpeg_quality keep the image small. skip_if_unchanged skips work on an unchanged screen.
- screen_act: up to 40 actions (click, double_click, right_click, type, hotkey, scroll, wait), then a verify capture.

## Approval (lib/screen-policy.ts)
Follows VENIRA_SECURITY_PROFILE only; no action is blocked outright.

| profile | screen_act |
|---|---|
| strict | every call needs approval |
| balanced (default) | approval for risky hotkeys and keyboard input into a terminal window |
| trusted, off | no approval |

screen_inspect never asks. Retry an approved call with the same actions plus approval_id.
If a terminal gains focus mid-chain, the chain stops: send only the remaining actions.
Terminal detection reads the foreground window title, so it is best-effort.
