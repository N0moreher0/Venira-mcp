/**
 * Screen v3: the stale-ID guard, the stealth pattern mapping and the snapshot cache keys.
 *
 * No screen and no Windows needed - the guard is driven with a stub backend, which is exactly
 * the point: the guard must decide from the recorded metadata alone.
 */
import assert from "node:assert/strict";
import {
  checkStaleElement,
  normalizeLabel,
  patternForRole,
  resetScreenSession,
  seedScreenElements,
  targetKeyOf,
} from "../tools/screenshot.js";
import type { UIElement } from "../tools/screenshot.js";

type Backend = Parameters<typeof checkStaleElement>[0];

const button = (over: Partial<UIElement> = {}): UIElement => ({
  id: 1,
  box: [0, 0, 100, 30],
  center: [50, 15],
  score: 1,
  source: "a11y",
  label: "Save",
  role: "Button",
  automationId: "SaveButton",
  ...over,
});

const stub = (probe: unknown): Backend => ({ name: "stub", probe } as unknown as Backend);

// --- the pattern map --------------------------------------------------------
assert.equal(patternForRole("Button"), "invoke");
assert.equal(patternForRole("Hyperlink"), "invoke");
assert.equal(patternForRole("CheckBox"), "toggle");
assert.equal(patternForRole("RadioButton"), "toggle");
assert.equal(patternForRole("ListItem"), "select");
assert.equal(patternForRole("TabItem"), "select");
assert.equal(patternForRole("Edit"), undefined);
assert.equal(patternForRole(undefined), undefined);

// --- labels and target keys -------------------------------------------------
assert.equal(normalizeLabel("  Save   File "), "save file");
assert.equal(normalizeLabel(undefined), "");
assert.equal(targetKeyOf({ hwnd: 12 }), "hwnd:12");
assert.equal(targetKeyOf({ windowTitle: "Notepad" }), "Notepad");
assert.equal(targetKeyOf({}), "monitor:0");
assert.equal(targetKeyOf({ monitorIndex: 2 }), "monitor:2");

async function main(): Promise<void> {
  resetScreenSession();
  seedScreenElements([button()]);

  // --- the control is still the same one ----------------------------------
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async () => ({ name: "Save", role: "Button", automationId: "SaveButton", by: "aid" })),
      1,
      warnings,
    );
    assert.equal(error, null);
    assert.equal(warnings.length, 0);
  }

  // --- the label changed ----------------------------------------------------
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async () => ({ name: "Save as", role: "Button", automationId: "SaveButton", by: "aid" })),
      1,
      warnings,
    );
    assert.ok(error);
    assert.ok(error.includes("[screen_stale_element]"));
    assert.ok(error.includes("save as"));
  }

  // --- the role changed -----------------------------------------------------
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async () => ({ name: "Save", role: "Edit", automationId: "SaveButton", by: "aid" })),
      1,
      warnings,
    );
    assert.ok(error);
    assert.ok(error.includes("[screen_stale_element]"));
  }

  // --- the recorded metadata wins over the live element --------------------
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async () => ({ name: "Save", role: "Button", automationId: "SaveButton", by: "aid" })),
      1,
      warnings,
      { label: "Save as", role: "Button", automationId: "SaveButton" },
    );
    assert.ok(error);
    assert.ok(error.includes("[screen_stale_element]"));
  }

  // --- the automation id is gone, but the same control sits under the point --
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async (_x: number, _y: number, options?: { automationId?: string }) =>
        options?.automationId ? null : { name: "Save", role: "Button", by: "point" },
      ),
      1,
      warnings,
    );
    assert.equal(error, null);
  }

  // --- the control is gone: a different interactive control is under the point
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async (_x: number, _y: number, options?: { automationId?: string }) =>
        options?.automationId ? null : { name: "Cancel", role: "Button", by: "point" },
      ),
      1,
      warnings,
    );
    assert.ok(error);
    assert.ok(error.includes("[screen_stale_element]"));
    assert.ok(error.includes("cancel"));
  }

  // --- a container under the point proves nothing: fail open --------------
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async (_x: number, _y: number, options?: { automationId?: string }) =>
        options?.automationId ? null : { name: "", role: "Group", by: "point" },
      ),
      1,
      warnings,
    );
    assert.equal(error, null);
    assert.ok(warnings.some((w) => w.includes("stale_guard_unverified")));
  }

  // --- found by point, a different role but the same name: not proof --------
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async () => ({ name: "Save", role: "Group", by: "point" })),
      1,
      warnings,
    );
    assert.equal(error, null);
  }

  // --- nothing to probe at all: fail open ----------------------------------
  {
    const warnings: string[] = [];
    const error = await checkStaleElement(stub(async () => null), 1, warnings);
    assert.equal(error, null);
    assert.ok(warnings.some((w) => w.includes("stale_guard_unverified")));
  }

  {
    const warnings: string[] = [];
    const error = await checkStaleElement({ name: "stub" } as unknown as Backend, 1, warnings);
    assert.equal(error, null);
    assert.ok(warnings.some((w) => w.includes("stale_guard_unverified")));
  }

  {
    // An element without an automation id falls back to the point probe.
    resetScreenSession();
    seedScreenElements([button({ automationId: undefined })]);
    const warnings: string[] = [];
    const error = await checkStaleElement(
      stub(async () => ({ name: "Save", role: "Button", by: "point" })),
      1,
      warnings,
    );
    assert.equal(error, null);
  }

  resetScreenSession();
  console.log("screen-v3: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
