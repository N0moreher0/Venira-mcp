/**
 * Screen v3: the stale-ID guard, the stealth pattern mapping and the snapshot cache keys.
 *
 * No screen and no Windows needed - the guard is driven with a stub backend, which is exactly
 * the point: the guard must decide from the recorded metadata alone.
 */
import assert from "node:assert/strict";
import {
  checkStaleElement,
  drawCross,
  newRaster,
  renderMarked,
  normalizeLabel,
  patternForRole,
  resetScreenSession,
  runClick,
  runType,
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

// --- the last-click cross keeps its centre open --------------------------------
const canvas = newRaster(40, 40);
drawCross(canvas, 20, 20);
const redAt = (x: number, y: number) => canvas.data[(y * 40 + x) * 4];
assert.equal(redAt(20, 20), 0);
assert.equal(redAt(28, 20), 255);
assert.equal(redAt(20, 12), 255);
drawCross(canvas, -100, 500); // off the picture: nothing to draw, nothing to throw

// --- the grid: off unless asked ------------------------------------------------
const frame = { outW: 300, quality: 80, originX: 50, originY: 50, png: true };
const plain = renderMarked(newRaster(300, 200), [], frame);
const ruled = renderMarked(newRaster(300, 200), [], { ...frame, grid: true });
assert.equal(plain.mime, "image/png");
assert.equal(plain.width, 300);
assert.ok(!plain.data.equals(ruled.data));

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


  // --- stealth click and type: how a control is reached, and why it is not ------
  {
    type Call = { aid: string; pattern: string; value?: string; locator?: { x: number; y: number; name?: string; role?: string } };
    const calls: Call[] = [];
    let mouse = 0;
    const acting = (applied: boolean): Backend =>
      ({
        name: "stub",
        invoke: async (aid: string, pattern: string, value?: string, locator?: Call["locator"]) => {
          calls.push({ aid, pattern, value, locator });
          return applied;
        },
        mouse: async () => {
          mouse++;
        },
      }) as unknown as Backend;

    // with an automation id
    assert.equal(await runClick(acting(true), { type: "click" }, [50, 15], button(), true), "stealth invoke");
    assert.equal(calls[0].aid, "SaveButton");
    assert.deepEqual(calls[0].locator, { x: 50, y: 15, name: "Save", role: "Button" });

    // without one: found by position, said so in the report
    const bare = button({ automationId: undefined });
    assert.equal(await runClick(acting(true), { type: "click" }, [50, 15], bare, true), "stealth invoke by position");
    assert.equal(calls[1].aid, "");

    // a checkbox toggles, a menu item invokes
    assert.equal(await runClick(acting(true), { type: "click" }, [0, 0], button({ role: "CheckBox" }), true), "stealth toggle");
    assert.equal(await runClick(acting(true), { type: "click" }, [0, 0], button({ role: "MenuItem" }), true), "stealth invoke");

    // the pattern was refused: the message names the missing AutomationId, not a missing pattern
    await assert.rejects(runClick(acting(false), { type: "click" }, [50, 15], bare, true), (e: Error) => {
      assert.ok(e.message.includes("[screen_stealth_unsupported]"));
      assert.ok(e.message.includes("AutomationId"));
      assert.ok(e.message.includes("stealth:\"off\""));
      return true;
    });
    await assert.rejects(runClick(acting(false), { type: "click" }, [50, 15], button(), true), (e: Error) => e.message.includes("did not accept the invoke pattern"));

    // a role with no click pattern, a double click and a click without an element
    await assert.rejects(runClick(acting(true), { type: "click" }, [0, 0], button({ role: "Group" }), true), (e: Error) => e.message.includes("exposes no click pattern"));
    await assert.rejects(runClick(acting(true), { type: "double_click" }, [0, 0], button(), true), (e: Error) => e.message.includes("needs the mouse"));
    await assert.rejects(runClick(acting(true), { type: "click" }, [5, 5], undefined, true), (e: Error) => e.message.includes("no element id"));

    // stealth off: the real mouse, never the pattern
    const before = calls.length;
    assert.equal(await runClick(acting(true), { type: "click" }, [5, 5], button(), false), "mouse");
    assert.equal(mouse, 1);
    assert.equal(calls.length, before);

    // typing
    const edit = button({ role: "Edit", label: "Search", automationId: undefined });
    assert.equal(await runType(acting(true), { type: "type", text: "hi" }, edit, true), "stealth value by position");
    assert.equal(calls[calls.length - 1].value, "hi");
    assert.equal(await runType(acting(true), { type: "type", text: "hi" }, edit, false), null);
    await assert.rejects(runType(acting(false), { type: "type", text: "hi" }, edit, true), (e: Error) => e.message.includes("AutomationId"));
    await assert.rejects(runType(acting(true), { type: "type", text: "hi" }, button(), true), (e: Error) => e.message.includes("not a text field"));
    await assert.rejects(runType(acting(true), { type: "type", text: "hi" }, undefined, true), (e: Error) => e.message.includes("no element id"));
  }

  resetScreenSession();
  console.log("screen-v3: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
