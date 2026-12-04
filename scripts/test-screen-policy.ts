import assert from "node:assert/strict";
import { preflightReason, riskOfAction, screenApprovalLevel } from "../lib/screen-policy.js";

assert.equal(screenApprovalLevel("strict"), "always");
assert.equal(screenApprovalLevel("balanced"), "risky");
assert.equal(screenApprovalLevel("trusted"), "never");
assert.equal(screenApprovalLevel("off"), "never");

const run = { type: "hotkey" as const, keys: ["Win", "R"] };
const save = { type: "hotkey" as const, keys: ["LeftControl", "S"] };
const text = { type: "type" as const, text: "hello" };
assert.ok(riskOfAction(run));
assert.equal(riskOfAction(save), null);
assert.equal(riskOfAction(text, "Untitled - Notepad"), null);
assert.ok(riskOfAction(text, "Windows PowerShell"));
assert.ok(riskOfAction(save, "Command Prompt"));
assert.equal(preflightReason("never", [run]), null);
assert.ok(preflightReason("always", [save]));
assert.ok(preflightReason("risky", [save, run]));
assert.equal(preflightReason("risky", [save, text]), null);
console.log("screen-policy: all checks passed");
