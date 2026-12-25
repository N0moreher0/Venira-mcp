import type { Harness } from "./harness.js";

export async function runDiagnostics($h: Harness): Promise<void> {
  const { call, check, dir, textOf } = $h;
  const asEnvelope = (result: unknown) => JSON.parse(textOf(result) || "{}");
  // 11d-bis. Diagnostics + read planning (deterministic, no model call).
  console.log("[verify] checking diagnostics...");
  const githubEmptyPending = asEnvelope(
    await call("github_connect", { action: "poll", pending_id: "" }),
  );
  check(
    "github_poll_empty_pending_id_is_specific",
    githubEmptyPending.ok === false &&
      githubEmptyPending.error?.code === "invalid_request" &&
      /cannot be empty/i.test(String(githubEmptyPending.error?.message ?? "")),
    githubEmptyPending,
  );

}
