import type { Harness } from "./harness.js";

export async function runDiagnostics($h: Harness): Promise<void> {
  const { call, check, dir, textOf } = $h;
  const asEnvelope = (result: unknown) => JSON.parse(textOf(result) || "{}");
  // 11d-bis. Diagnostics + read planning (deterministic, no model call).
  console.log("[verify] checking diagnostics...");
  const explainEconn = asEnvelope(
    await call("explain_error", {
      error_text:
        "Error: connect ECONNREFUSED 127.0.0.1:5432\n    at TCPConnectWrap.afterConnect",
    }),
  );
  check(
    "explain_error_econnrefused",
    explainEconn.ok === true &&
      explainEconn.data?.matched === true &&
      explainEconn.data?.diagnoses?.[0]?.rule_id === "net.econnrefused",
    explainEconn.data,
  );

  const explainTs = asEnvelope(
    await call("explain_error", {
      error_text:
        "src/git-provider.ts:120 - error TS2322: Type 'string' is not assignable to type 'number'.",
    }),
  );
  check(
    "explain_error_typescript",
    explainTs.ok === true &&
      explainTs.data?.matched === true &&
      explainTs.data?.diagnoses?.[0]?.rule_id === "ts.type_error" &&
      (explainTs.data?.next_actions ?? []).some(
        (action: { tool?: string }) => action.tool === "read_file",
      ),
    explainTs.data,
  );
  const explainVenira = asEnvelope(
    await call("explain_error", {
      error_text: "[path_escape] Path is outside the workspace: ../secrets.txt",
    }),
  );
  check(
    "explain_error_venira_path_escape",
    explainVenira.ok === true &&
      explainVenira.data?.matched === true &&
      explainVenira.data?.diagnoses?.[0]?.rule_id === "venira.path_escape",
    explainVenira.data,
  );
  const explainSensitive = asEnvelope(
    await call("explain_error", {
      error_text: "[sensitive_result] Path is protected by policy",
    }),
  );
  check(
    "explain_error_venira_sensitive_result",
    explainSensitive.ok === true &&
      explainSensitive.data?.matched === true &&
      explainSensitive.data?.diagnoses?.[0]?.rule_id === "venira.sensitive_result",
    explainSensitive.data,
  );
  const explainUnknown = asEnvelope(
    await call("explain_error", { error_text: "everything is fine" }),
  );
  check(
    "explain_error_unknown_is_ok",
    explainUnknown.ok === true && explainUnknown.data?.matched === false,
    explainUnknown.data,
  );
  // Roadmap item 17: the codes that make an agent loop must be diagnosable.
  const explainRepeat = asEnvelope(
    await call("explain_error", {
      error_text:
        "[repeated_failure] This exact invocation already failed in this session (exit code 1, 1 time(s)). The command was not run again.",
    }),
  );
  check(
    "explain_error_venira_repeated_failure",
    explainRepeat.ok === true &&
      explainRepeat.data?.matched === true &&
      explainRepeat.data?.diagnoses?.[0]?.rule_id === "venira.repeated_failure" &&
      (explainRepeat.data?.diagnoses?.[0]?.retry_hint ?? "").includes("identical"),
    explainRepeat.data,
  );
  const explainStale = asEnvelope(
    await call("explain_error", {
      error_text:
        "[stale_content] The file changed since you read it (current sha256 aabbccddeeff..., expected 1122334455...).",
    }),
  );
  check(
    "explain_error_venira_stale_content",
    explainStale.ok === true &&
      explainStale.data?.matched === true &&
      explainStale.data?.diagnoses?.[0]?.rule_id === "venira.stale_content",
    explainStale.data,
  );
  const explainDenied = asEnvelope(
    await call("explain_error", {
      error_text: "[command_denied] Blocked by deny.filesystem_root_delete: refuses to delete a filesystem root.",
    }),
  );
  check(
    "explain_error_venira_command_denied",
    explainDenied.ok === true &&
      explainDenied.data?.matched === true &&
      explainDenied.data?.diagnoses?.[0]?.rule_id === "venira.command_denied",
    explainDenied.data,
  );
  const explainShellMissing = asEnvelope(
    await call("explain_error", {
      error_text: '[shell_unavailable] Shell "pwsh" (pwsh) was not found, so the command did not run.',
    }),
  );
  check(
    "explain_error_venira_shell_unavailable",
    explainShellMissing.ok === true &&
      explainShellMissing.data?.matched === true &&
      explainShellMissing.data?.diagnoses?.[0]?.rule_id === "venira.shell_unavailable",
    explainShellMissing.data,
  );
  const explainOldText = asEnvelope(
    await call("explain_error", {
      error_text: "[old_text_not_found] old_text not found in src/app.ts.",
    }),
  );
  check(
    "explain_error_venira_old_text_not_found",
    explainOldText.ok === true &&
      explainOldText.data?.matched === true &&
      explainOldText.data?.diagnoses?.[0]?.rule_id === "venira.old_text_not_found",
    explainOldText.data,
  );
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
  const explainEmpty = asEnvelope(await call("explain_error", {}));
  check(
    "explain_error_requires_input",
    explainEmpty.error?.code === "invalid_request",
    explainEmpty,
  );

}
