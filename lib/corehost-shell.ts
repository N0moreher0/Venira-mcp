/**
 * corehost shell operations: shell_run, shell_status, shell_cancel.
 * Extracted from corehost.ts; behaviour is unchanged (policy gate, approval,
 * audit and secret redaction paths are moved verbatim).
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import crypto from "node:crypto";
import { commandKey, enabledShellOverrides, evaluateShellCommand, grantSessionApproval, hasSessionApproval, loadShellPolicy, parseShellCommand, recordApproval, recordDecision, redactSecrets, shellOverrideMatches, isShellOverride, type Decision, type ShellOverride } from "./shell-policy.js";
import { getShellCache, setShellCache } from "./shell-cache.js";
import * as approvals from "./approvals.js";
import { awaitApprovalGrant, buildApprovalPayload, parseApprovalWaitSeconds, redeemApproval, requestApproval } from "./approval-gate.js";
import { PLATFORM } from "./workspace.js";
import { checkpointBeforeRestore, type RestoreCheckpoint } from "./restore-checkpoint.js";
import { assertSecretUsable, getSecretValueSync, markSecretUsed, redactSecretValues } from "./secrets.js";
import { redactSecretText } from "./secret-guard.js";
import { preflightShellCommandSecrets } from "./git-secret-guard.js";
import { parseBackgroundFlag } from "./env.js";
import { clampWaitSeconds, maxWaitSeconds } from "./call-budget.js";
import { errorWithData, resolveInWorkspace, type RustResponse } from "./corehost-common.js";
import {
  clearShellFailure,
  findShellRepeat,
  fingerprintShellInvocation,
  recordShellFailure,
} from "./shell-repeat.js";
import { isSpawnNotFound, shellUnavailableMessage } from "./shell-unavailable.js";
import {
  buildShellInvocation,
  decodeShellOutput,
  defaultShellForPlatform as hostDefaultShell,
  resolveShellBinary,
  shellRuntimeHint,
  stripAnsi,
  type ShellKind,
} from "./shell-invocation.js";
import { shellRuns, pruneShellRuns, TAIL_LIMIT, MAX_OUTPUT_BYTES, trimTail, appendCapped, buildShellEnv, normalizeSecretEnv, killTree, SHELL_EXIT_EARLY, SHELL_MAX_TIMEOUT_MS, SHELL_TIMEOUT_POLICY, type ShellRun } from "./corehost-shell-state.js";

/** A surviving grandchild can keep the stdio pipes open so close never
 *  fires: after exit, give the pipes this long to drain, then destroy them
 *  and release the caller. Also bounds the finished-run wait on the async
 *  shell path (see opShellRun). */
const CLOSE_GRACE_MS = 3000;

/** A background shell_run returns this long after spawn: long enough for a
 *  fast command to finish, short enough that a slow job is not held up. */
const ASYNC_PROMPT_RETURN_MS = 500;

function defaultShellForPlatform(): string {
  return hostDefaultShell();
}

// Value is seconds (fractional ok); 0/unset = 10 min default; the cap stays VENIRA_SHELL_MAX_TIMEOUT_MS.
function clampTimeout(value: unknown): number {
  const raw = value === undefined || value === null || value === "" ? 600 : Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return 600_000;
  return Math.min(Math.floor(raw * 1000), SHELL_MAX_TIMEOUT_MS);
}

export async function opShellRun(
  args: Record<string, unknown>,
  root: string,
  sessionId: string,
): Promise<RustResponse> {
  const command = String(args.command ?? "");
  if (!command.trim()) {
    throw new Error("[invalid_request] `command` must be a non-empty string.");
  }
  const shell = (args.shell as string | undefined) ?? process.env.VENIRA_DEFAULT_SHELL ?? defaultShellForPlatform();
  const cwd = resolveInWorkspace(args.relative_cwd as string | undefined, root);

  const runId = crypto.randomUUID().slice(0, 12);
  const killKey = crypto.randomBytes(16).toString("hex");
  const secretNames = normalizeSecretEnv(args.secret_env);
  const timeoutMs = clampTimeout(args.timeout_s);
  const foreground = !parseBackgroundFlag(args.background);
  const requestedWaitS = Math.max(0, Number(args.wait_s ?? 0)) || 0;
  const waitS = clampWaitSeconds(args.wait_s);
  // A foreground call is bounded too: past this it hands back the run_id.
  const blockCapS = args.max_block_s === undefined ? maxWaitSeconds() : clampWaitSeconds(args.max_block_s);
  const hybrid = waitS > 0;
  // Roadmap item 17: the fingerprint of this invocation. It carries the
  // normalized command, the shell, the resolved cwd and the non-secret
  // inputs - never a secret value.
  const fingerprint = fingerprintShellInvocation({
    command,
    shell,
    cwd,
    secretNames,
    timeoutMs,
    background: !foreground,
  });
  let override: ShellOverride | undefined;
  if (args.override !== undefined) {
    if (!isShellOverride(args.override)) {
      throw new Error("[invalid_request] override must be ALLOW_ENV_READ.");
    }
    override = args.override;
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    if (!reason || reason.length > 400) {
      throw new Error("[invalid_request] A non-empty reason of at most 400 characters is required with override.");
    }
    if (!enabledShellOverrides().has(override)) {
      throw new Error(
        `[override_not_enabled] Override ${override} is not enabled by the operator (rule: override.${override}). ` +
          `Set VENIRA_SHELL_OVERRIDES=${override} explicitly to enable it.`,
      );
    }
    if (!shellOverrideMatches(override, command, cwd, shell)) {
      throw new Error(
        `[override_scope_mismatch] Override ${override} does not cover this command (rule: override.${override}); ` +
          `remove override or use a command within its documented scope.`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // 1. Policy gate: deny → throw, ask → approval flow, allow → continue.
  // -------------------------------------------------------------------------
  const evaluatedDecision = evaluateShellCommand(command, cwd, {
    ...(override ? { override, overrideReason: String(args.reason).trim() } : {}),
    shell,
  });
  const decision: Decision =
    secretNames.length > 0 && evaluatedDecision.tier !== "deny"
      ? {
          ...evaluatedDecision,
          tier: "ask",
          rule: "ask.secret_env_injection",
          reason: "Injecting stored secrets into a shell child requires explicit human approval.",
        }
      : evaluatedDecision;
  const dryRun = [1, true, "1", "true"].includes(args.dry_run as number | boolean | string);
  if (!dryRun) recordDecision(decision);
  const parsed = parseShellCommand(command, { shell });
  await preflightShellCommandSecrets({ command, parsed, cwd, root, shell });
  const approvalKey = commandKey(parsed);
  // Everything an approval covers: a grant only redeems for this exact call.
  const approvalBinding = approvals.bindingHash({
    command,
    shell,
    cwd,
    secret_env: secretNames,
    rule: decision.rule,
  });
  let approver: string | null = decision.rule.startsWith("override.")
    ? `agent:${decision.rule.slice("override.".length)}`
    : null;

  if (dryRun) {
    const sessionCovered = decision.tier === "ask" && hasSessionApproval(sessionId, decision, approvalKey);
    // Roadmap item 15 (P2): with the policy switched off, `tier: allow` says
    // nothing about the command. The balanced verdict is reported next to it,
    // so the agent can see what the real policy would decide.
    const policyMode = loadShellPolicy().mode;
    let bypassed: { tier: string; rule: string; reason: string } | undefined;
    if (policyMode === "off") {
      try {
        const strict = evaluateShellCommand(command, cwd, { mode: "balanced", shell });
        bypassed = { tier: strict.tier, rule: strict.rule, reason: strict.reason };
      } catch {
        bypassed = undefined;
      }
    }
    return {
      status: "completed",
      result: {
        kind: "shell_dry_run",
        data: {
          dry_run: true,
          command: redactSecretValues(redactSecrets(command)),
          shell,
          cwd,
          tier: decision.tier,
          rule: decision.rule,
          reason: decision.reason,
          mode: decision.mode,
          would_run: decision.tier === "allow" || sessionCovered,
          requires_approval: decision.tier === "ask" && !sessionCovered,
          denied: decision.tier === "deny",
          ...(bypassed
            ? {
                policy_mode: policyMode,
                bypassed_verdict: bypassed,
                note:
                  `The shell policy is off (mode=${policyMode}), so tier=allow means "no check ran". ` +
                  "bypassed_verdict is what the balanced policy would decide. Nothing was executed and no approval was created.",
              }
            : {}),
          ...(bypassed
            ? {}
            : { note: "Nothing was executed and no approval was requested." }),
        },
      },
    };
  }

  if (
    decision.tier === "allow" &&
    secretNames.length === 0 &&
    !override &&
    !args.approval_token &&
    !args.approval_id &&
    !parseBackgroundFlag(args.background)
  ) {
    const cached = getShellCache(command, cwd, shell);
    if (cached) {
      const [cachedStdout, cachedStderr] = await Promise.all([
        redactSecretText(cached.output),
        redactSecretText(cached.error),
      ]);
      return {
        status: "completed",
        result: {
          kind: "shell_run",
          data: {
            run_id: runId,
            running: false,
            exit_code: cached.exitCode,
            truncated: false,
            dropped_bytes: 0,
            timed_out: false,
            stdout: cachedStdout.text,
            stderr: cachedStderr.text,
            stdout_tail: trimTail(cachedStdout.text),
            stderr_tail: trimTail(cachedStderr.text),
            cached: true,
            policy: { decision: decision.tier, rule: decision.rule, mode: decision.mode, approver },
          },
        },
      };
    }
  }

  if (decision.tier === "deny") {
    throw new Error(
      `[command_denied] Blocked by ${decision.rule}: ${decision.reason} ` +
        `Hint: policy refuses this command; do not retry. Ask the user to run it manually if it is genuinely needed.`,
    );
  }

  // -------------------------------------------------------------------------
  // 1b. Repeated-failure guard (roadmap item 17).
  //
  // The identical invocation already failed in this session. Running it again
  // would only reproduce the same error, so the caller gets the previous
  // evidence instead. A deliberate rerun is possible with retry_failed=true, and
  // any change to the command, the shell, the cwd or the inputs makes it a
  // different invocation that runs normally.
  // -------------------------------------------------------------------------
  const intentionalRetry =
    args.retry_failed === true || args.retry_failed === 1 || args.retry_failed === "1";
  if (!intentionalRetry) {
    const repeat = findShellRepeat(sessionId, fingerprint);
    if (repeat) {
      throw errorWithData(
        "repeated_failure",
        `This exact invocation already failed in this session ` +
          `(exit code ${repeat.exit_code ?? "none"}${repeat.timed_out ? ", timed out" : ""}, ` +
          `${repeat.failures} time(s)). The command was not run again.`,
        {
          repeat_detected: true,
          ran: false,
          match: repeat.secret_env.length > 0 ? "command_and_inputs" : "exact",
          previous: {
            exit_code: repeat.exit_code,
            timed_out: repeat.timed_out,
            stderr_tail: repeat.stderr_tail,
            failed_at: repeat.failed_at,
            failures: repeat.failures,
          },
          ...(repeat.secret_env.length > 0 ? { secret_env: repeat.secret_env } : {}),
          ...(repeat.secret_env.length > 0
            ? { note: "Secret values are not compared: the fingerprint covers the secret names only." }
            : {}),
          next_step:
            "Read previous.stderr_tail, fix the cause, then change the command or its inputs. " +
            "Pass retry_failed=true only when you deliberately want the identical command to run again.",
        },
      );
    }
  }

  for (const name of secretNames) assertSecretUsable(name);

  if (decision.tier === "ask") {
    const legacyToken = typeof args.approval_token === "string" ? args.approval_token.trim() : "";
    const approvalId = typeof args.approval_id === "string" ? args.approval_id.trim() : "";
    if (legacyToken && !approvalId) {
      throw new Error(
        `[approval_invalid] approval_token was removed in v1.15 (rule: ${decision.rule}). ` +
          `Hint: call shell_run again without it; a human grants the new approval_id, then retry once with it.`,
      );
    }
    if (hasSessionApproval(sessionId, decision, approvalKey)) {
      approver = "user:session";
      recordApproval("approved");
    } else if (approvalId) {
      const v = redeemApproval("shell", sessionId, approvalId, approvalBinding, "shell_run");
      if (!v.ok) {
        throw new Error(`[approval_invalid] Approval ${approvalId} ${v.reason}. Hint: ${v.hint}`);
      }
      approver = "user:cli";
      recordApproval("approved");
      // Scope comes from the human's grant, never from the model's arguments.
      if (v.scope === "session" && approvals.sessionScopeAllowed(decision.rule)) {
        grantSessionApproval(sessionId, decision, approvalKey);
      }
    } else {
      const shellSubject = {
        tool: "shell_run",
        command: redactSecretValues(redactSecrets(command)),
        shell,
        cwd,
        secretEnv: secretNames,
        rule: decision.rule,
        reason: decision.reason,
        binding: approvalBinding,
      };
      const pending = requestApproval("shell", sessionId, shellSubject);
      const pendingId = pending.approval_id;
      // Optional: wait for the human inside this call (saves a round-trip).
      const waitMs = parseApprovalWaitSeconds(args.approval_wait_s);
      const granted = waitMs > 0 && (await awaitApprovalGrant(sessionId, pendingId, approvalBinding, waitMs));
      if (granted) {
        const v = redeemApproval("shell", sessionId, pendingId, approvalBinding, "shell_run");
        if (!v.ok) {
          throw new Error(`[approval_invalid] Approval ${pendingId} ${v.reason}. Hint: ${v.hint}`);
        }
        approver = "user:cli";
        recordApproval("approved");
        if (v.scope === "session" && approvals.sessionScopeAllowed(decision.rule)) {
          grantSessionApproval(sessionId, decision, approvalKey);
        }
      } else {
        return {
          status: "completed",
          result: {
            kind: "shell_approval",
            data: {
              approval_required: true,
              approval_id: pendingId,
              command: redactSecretValues(redactSecrets(command)),
              shell,
              cwd,
              rule: decision.rule,
              reason: decision.reason,
              mode: decision.mode,
              ...(waitMs > 0 ? { waited_ms: waitMs } : {}),
              approval: buildApprovalPayload("shell", pending, shellSubject, redactSecretValues(redactSecrets(command))),
              note: `A human must run: ${pending.approve_command} (then retry once with approval_id). Do not loop or retry before they confirm.`,
            },
          },
        };
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Execution with hardening: env scrub, output cap, timeout, tree kill.
  // -------------------------------------------------------------------------
  // `git restore` overwrites uncommitted edits and balanced.workspace_delete removes files. Both tiers run
  // unattended only because the change is recoverable, so they must get their checkpoint or the command
  // does not run; a human-approved restore is checkpointed best-effort.
  let checkpoint: RestoreCheckpoint | null = null;
  let checkpointError: string | null = null;
  try {
    checkpoint = await checkpointBeforeRestore(parsed, cwd, root);
  } catch (error) {
    checkpointError = error instanceof Error ? error.message : String(error);
  }
  if (
    (decision.rule === "balanced.local_dev" || decision.rule === "balanced.workspace_delete") &&
    (checkpointError || checkpoint?.truncated)
  ) {
    throw new Error(
      `[checkpoint_failed] the command was not run because its safety checkpoint could not be completed ` +
        `(${checkpointError ?? "checkpoint truncated by snapshot limits"}). ` +
        `Hint: create a narrower snapshot of the files yourself, or ask the user to approve the command.`,
    );
  }
  // Roadmap item 15: the invocation carries the OS-specific fix-ups (cmd
  // verbatim arguments, the PowerShell exit-code wrapper). The policy, the
  // audit row and the approval binding still describe the user's command.
  const invocation = buildShellInvocation(shell, command);
  const { file, args: spawnArgs } = invocation;
  const binary = resolveShellBinary(shell);
  const shellKind: ShellKind = binary.kind;

  // Secrets are decrypted only now (post-approval) and handed to the child
  // through the environment: the command string stays free of values.
  const secretEnvValues: Record<string, string> = {};
  for (const name of secretNames) {
    // Expiry/missing are checked here: an unusable credential must fail before
    // the child process starts, with a rotation hint the agent can act on.
    assertSecretUsable(name);
    const value = getSecretValueSync(name);
    if (value === undefined) {
      throw new Error(
        `[secret_missing] secret_env refers to "${name}" but it is not in the secret store. ` +
          `Hint: run secret action=list, or action=set name=${name}.`,
      );
    }
    secretEnvValues[name] = value;
  }
  // Best-effort rotation bookkeeping: last_used_at / use_count.
  for (const name of secretNames) {
    void markSecretUsed(name, "tool").catch(() => undefined);
  }

  let child: ChildProcess;
  let spawnError: Error | null = null;
  try {
    child = spawn(file, spawnArgs, {
      cwd,
      env: buildShellEnv(secretEnvValues),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // cmd.exe does not understand Node's argument escaping: the command has
      // to reach the OS exactly as the user wrote it (roadmap item 15).
      ...(invocation.verbatim ? { windowsVerbatimArguments: true } : {}),
      // POSIX: own process group so a timeout/cancel can kill grandchildren.
      detached: PLATFORM !== "win32",
    });
  } catch (error) {
    throw new Error(`[io_error] Cannot start shell: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Resolved by 'close' (stdio flushed) or 'error'; a foreground caller awaits
  // it so the final stdout/stderr chunk cannot be lost.
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  // Soft timeouts leave the command running, but a foreground caller must not stay
  // blocked (and block the serialized request queue) past its own deadline.
  let releaseForeground!: () => void;
  const foregroundReleased = new Promise<void>((resolve) => {
    releaseForeground = resolve;
  });
  const run: ShellRun = {
    run_id: runId,
    kill_key: killKey,
    command,
    shell,
    cwd,
    process: child,
    stdout_tail: "",
    stderr_tail: "",
    stdout_full: "",
    stderr_full: "",
    running: true,
    exit_code: null,
    cancelled: false,
    started_at: Date.now(),
    closedPromise,
    decision: { tier: decision.tier, rule: decision.rule, reason: decision.reason, approver },
    timeout_ms: timeoutMs,
    timed_out: false,
    dropped_bytes: 0,
    timer: null,
  };
  shellRuns.set(runId, run);
  pruneShellRuns();

  // Roadmap item 17: remember a failure so the identical invocation is not
  // repeated silently. A success clears the memory again. The outcome is
  // recorded once, whichever of 'close' / 'error' fires last.
  //
  // A missing shell binary is not remembered: the command never ran, the
  // error already carries the install hint, and remembering it would hide
  // that hint behind a `repeated_failure` on the next call.
  let outcomePromise: Promise<void> | null = null;
  let shellMissing = false;
  let outputDecoded = false;
  /** Decode a UTF-16 stream (the WSL launcher), drop the ANSI colours and
   *  strip stray NUL bytes. */
  const decodeRunOutput = () => {
    const out = decodeShellOutput(run.stdout_full);
    const err = decodeShellOutput(run.stderr_full);
    if (out.decoded) {
      run.stdout_full = out.text;
      outputDecoded = true;
    }
    if (err.decoded) {
      run.stderr_full = err.text;
      outputDecoded = true;
    }
    const stdoutClean = stripAnsi(run.stdout_full);
    const stderrClean = stripAnsi(run.stderr_full);
    if (stdoutClean !== run.stdout_full) run.stdout_full = stdoutClean;
    if (stderrClean !== run.stderr_full) run.stderr_full = stderrClean;
  };
  const redactForCache = async (text: string): Promise<string> => {
    try {
      return (await redactSecretText(text)).text;
    } catch {
      return "[REDACTED]";
    }
  };
  const noteOutcome = (): Promise<void> => {
    if (outcomePromise) return outcomePromise;
    outcomePromise = (async () => {
      if (shellMissing) {
        clearShellFailure(sessionId, fingerprint);
        return;
      }
      if (run.exit_code !== 0 || run.timed_out) {
        let stderrTail = redactSecretValues(redactSecrets(run.stderr_tail));
        try {
          stderrTail = (await redactSecretText(run.stderr_tail)).text;
        } catch {
          stderrTail = "[REDACTED]";
        }
        recordShellFailure(sessionId, fingerprint, {
          exit_code: run.exit_code,
          timed_out: run.timed_out,
          stderr_tail: stderrTail,
          secretNames,
        });
      } else {
        clearShellFailure(sessionId, fingerprint);
      }
    })();
    return outcomePromise;
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    const out = appendCapped(run.stdout_full, text, MAX_OUTPUT_BYTES);
    run.stdout_full = out.text;
    if (out.dropped > 0) {
      run.dropped_bytes += out.dropped;
      recordApproval("output_capped");
    }
    // OPTIMIZATION: Only trim tail once at end, not on every chunk
    // run.stdout_tail = trimTail(run.stdout_full);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    const out = appendCapped(run.stderr_full, text, MAX_OUTPUT_BYTES);
    run.stderr_full = out.text;
    if (out.dropped > 0) {
      run.dropped_bytes += out.dropped;
      recordApproval("output_capped");
    }
    // OPTIMIZATION: Only trim tail once at end, not on every chunk
    // run.stderr_tail = trimTail(run.stderr_full);
  });
  child.on("exit", (code, signal) => {
    run.running = false;
    run.finished_at = Date.now();
    run.cancelled = signal === "SIGTERM" || signal === "SIGKILL";
    run.exit_code = code ?? (signal ? -1 : 0);
    run.process = null;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    // A surviving grandchild (seen on Windows after a tree kill) can keep the
    // stdio pipes open, so 'close' never fires and a foreground caller would
    // block until the MCP request itself times out. Give the pipes a short
    // grace period to drain, then destroy them and release the caller.
    const stuckPipeTimer = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveClosed();
    }, CLOSE_GRACE_MS);
    stuckPipeTimer.unref?.();
    child.once("close", () => clearTimeout(stuckPipeTimer));
  });
  // 'close' fires after stdio has flushed; a foreground caller must wait for it
  // or the last stdout/stderr chunk can be lost.
  child.on("close", async () => {
    // 'close' is the only safe moment to trim tails and cache final output.
    // On Windows 'exit' can fire before the last 'data' events, so trimming at
    // 'exit' (or right after spawn on the async path) used to freeze empty
    // tails forever — and could even poison the shell cache with empty output.
    decodeRunOutput();
    run.stdout_tail = trimTail(run.stdout_full);
    run.stderr_tail = trimTail(run.stderr_full);
    await noteOutcome();
    if (run.exit_code === 0 && run.stdout_full.length < 10000) {
      const [cachedOut, cachedErr] = await Promise.all([
        redactForCache(run.stdout_full),
        redactForCache(run.stderr_full),
      ]);
      setShellCache(command, cwd, cachedOut, cachedErr, run.exit_code ?? 0, shell);
    }
    resolveClosed();
  });
  child.on("error", async (error) => {
    spawnError = error;
    shellMissing = isSpawnNotFound(error);
    // Foreground results return stderr_full, so the failure must be there too, not only in the tail.
    run.stderr_full = appendCapped(run.stderr_full, `[spawn error] ${error.message}\n`, MAX_OUTPUT_BYTES).text;
    run.running = false;
    run.finished_at = Date.now();
    run.exit_code = -1;
    run.process = null;
    run.stderr_tail = (run.stderr_tail + `\n[spawn error] ${error.message}`).slice(-TAIL_LIMIT);
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    await noteOutcome();
    resolveClosed();
  });

  if (timeoutMs > 0) {
    const policy = SHELL_TIMEOUT_POLICY;
    run.timer = setTimeout(() => {
      if (!run.running) return;
      run.timed_out = true;
      if (policy === "hard") {
        // hard: kill the whole process tree at the deadline.
        recordApproval("timed_out");
        const timedOutChild = run.process;
        killTree(timedOutChild);
        // Watchdog: if taskkill/SIGKILL did not end the process, force it so a
        // foreground call cannot wait on 'close' indefinitely.
        const killWatchdog = setTimeout(() => {
          if (!run.running) return;
          try { timedOutChild?.kill("SIGKILL"); } catch { /* already gone */ }
          timedOutChild?.stdout?.destroy();
          timedOutChild?.stderr?.destroy();
          run.running = false;
          run.finished_at = Date.now();
          run.exit_code = run.exit_code ?? -1;
          resolveClosed();
        }, 5000);
        killWatchdog.unref?.();
      } else {
        // soft: only warn; the command keeps running and can still be polled/cancelled.
        recordApproval("timeout_warn");
        releaseForeground();
      }
    }, timeoutMs);
    run.timer.unref?.();
  }

  let hybridFinished = false;
  if (foreground && !hybrid) {
    // Foreground: block until the process has exited *and* stdout/stderr are
    // flushed, so the call returns the complete final output. There is no 2 s
    // cap here: the only bound is timeout_ms (plus the tool-call budget).
    let blockTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      run.closedPromise,
      foregroundReleased,
      new Promise<void>((resolve) => { blockTimer = setTimeout(resolve, blockCapS * 1000); }),
    ]);
    clearTimeout(blockTimer);
  } else if (hybrid) {
    // Hybrid (wait_s): wait up to the caller's window for the command to
    // finish. If it does, finalise like a foreground call; if not, return the
    // run_id so the caller can poll shell_status.
    const deadline = Date.now() + waitS * 1000;
    while (run.running && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!run.running && run.exit_code !== null) {
      hybridFinished = true;
      await Promise.race([
        run.closedPromise,
        new Promise<void>((resolve) => setTimeout(resolve, CLOSE_GRACE_MS + 1_000)),
      ]);
    }
  } else {
    // Async: wait briefly for the process to actually start, fail, or finish a
    // fast command, then return the run_id for polling. The 2 s cap used to
    // freeze slow background commands behind a fixed delay; now the path
    // returns as soon as it knows the outcome (bounded by
    // ASYNC_PROMPT_RETURN_MS), and a genuinely slow command is still
    // running:true after the grace period.
    const deadline = Date.now() + ASYNC_PROMPT_RETURN_MS;
    await new Promise<void>((resolve) => {
      const check = () => {
        if (!run.running || run.exit_code !== null || spawnError || Date.now() >= deadline) resolve();
        else setTimeout(check, 25);
      };
      setTimeout(check, 25);
    });
    // A fast background command can finish before close flushes stdio. When the
    // run is already done, wait for close (bounded by the stuck-pipe grace
    // timer) so the tails are final instead of empty.
    if (!run.running && run.exit_code !== null) {
      await Promise.race([
        run.closedPromise,
        new Promise<void>((resolve) => setTimeout(resolve, CLOSE_GRACE_MS + 1_000)),
      ]);
    }
  }

  // The shell binary is not installed: nothing ran, so say so instead of returning exit_code -1.
  if (spawnError && isSpawnNotFound(spawnError)) {
    shellRuns.delete(runId);
    throw new Error(shellUnavailableMessage(shell, file, PLATFORM));
  }

  // The WSL launcher without an installed distribution answers with its own
  // message instead of the command's output (roadmap item 15).
  const shellHint = shellRuntimeHint(
    shell,
    shellKind,
    `${run.stdout_full}\n${run.stderr_full}`,
  );

  // Foreground and finished hybrid: output is final now (we awaited 'close'),
  // so trim tails and cache here. The plain async path does the same in the
  // 'close' handler instead — trimming here would freeze empty tails before
  // the child produced output.
  const finalise = hybridFinished || (foreground && !run.running);
  if (finalise) {
    decodeRunOutput();
    run.stdout_tail = trimTail(run.stdout_full);
    run.stderr_tail = trimTail(run.stderr_full);
    await noteOutcome();
    if (run.exit_code === 0 && run.stdout_full.length < 10000) {
      const [cachedOut, cachedErr] = await Promise.all([
        redactForCache(run.stdout_full),
        redactForCache(run.stderr_full),
      ]);
      setShellCache(command, cwd, cachedOut, cachedErr, run.exit_code ?? 0, shell);
    }
  }

  const [finalStdout, finalStderr] = await Promise.all([
    redactSecretText(finalise ? run.stdout_full : trimTail(run.stdout_full)),
    redactSecretText(finalise ? run.stderr_full : trimTail(run.stderr_full)),
  ]);
  const [finalTailStdout, finalTailStderr] = await Promise.all([
    redactSecretText(finalise ? run.stdout_tail : trimTail(run.stdout_full)),
    redactSecretText(finalise ? run.stderr_tail : trimTail(run.stderr_full)),
  ]);

  return {
    status: "completed",
    result: {
      kind: "shell_run",
      data: {
        run_id: runId,
        kill_key: run.kill_key,
        running: run.running,
        exit_code: run.exit_code,
        // Canonical fields: the final output when finished, the available tail
        // while still running or background. The *_tail aliases keep the
        // bounded view explicit for both cases.
        stdout: finalStdout.text,
        stderr: finalStderr.text,
        stdout_tail: finalTailStdout.text,
        stderr_tail: finalTailStderr.text,
        truncated: run.stdout_full.length >= MAX_OUTPUT_BYTES || run.stderr_full.length >= MAX_OUTPUT_BYTES,
        dropped_bytes: run.dropped_bytes,
        timed_out: run.timed_out,
        ...(waitS > 0 ? { wait_s: waitS, hybrid_finished: hybridFinished } : {}),
        ...(waitS < requestedWaitS ? { wait_capped: true } : {}),
        ...(secretNames.length > 0 ? { secret_env: secretNames } : {}),
        ...(binary.path ? { shell_path: binary.path } : {}),
        shell_kind: shellKind,
        ...(outputDecoded ? { output_decoded: true } : {}),
        ...(shellHint ? { shell_hint: shellHint } : {}),
        ...(checkpoint
          ? {
              checkpoint: {
                id: checkpoint.id,
                paths: checkpoint.paths,
                reused: checkpoint.reused,
                restore_with: `snapshot action=restore id=${checkpoint.id}`,
              },
            }
          : {}),
        ...(checkpointError ? { checkpoint_error: checkpointError } : {}),
        policy: { decision: run.decision.tier, rule: run.decision.rule, mode: decision.mode, approver },
      },
    },
  };
}

export async function opShellStatus(
  args: Record<string, unknown>,
): Promise<RustResponse> {
  const runId = args.run_id as string;
  const waitSeconds = clampWaitSeconds(args.wait_seconds);
  const run = shellRuns.get(runId);
  if (!run) {
    throw new Error(`[not_found] Unknown run_id: ${runId}. Hint: run ids live only in the session that started them; start a new run with shell_run.`);
  }

  if (waitSeconds > 0 && run.running) {
    // Exit-early is always on — return as soon as the exit code is known
    // instead of waiting out the entire window.
    const pollEarly = SHELL_EXIT_EARLY;
    const deadline = Date.now() + waitSeconds * 1000;
    while (run.running && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      if (pollEarly && !run.running) break;
    }
  }

  const [stdoutTail, stderrTail] = await Promise.all([
    redactSecretText(trimTail(run.stdout_full)),
    redactSecretText(trimTail(run.stderr_full)),
  ]);
  return {
    status: "completed",
    result: {
      // Roadmap item 15 (P2): the kind named the tool that produced it, so
      // `shell_status` no longer claims to be a `shell_run`.
      kind: "shell_status",
      data: {
        run_id: runId,
        running: run.running,
        exit_code: run.exit_code,
        cancelled: run.cancelled,
        stdout: stdoutTail.text,
        stderr: stderrTail.text,
        stdout_tail: stdoutTail.text,
        stderr_tail: stderrTail.text,
        truncated: run.stdout_full.length >= MAX_OUTPUT_BYTES || run.stderr_full.length >= MAX_OUTPUT_BYTES,
        dropped_bytes: run.dropped_bytes,
        timed_out: run.timed_out,
        // The envelope's elapsed_ms is the call; these are the run.
        // duration_ms is the command's true runtime (start -> finish): it
        // freezes at completion instead of growing with the record's age in
        // the run map (minimal-mode roadmap P2: a finished `echo` polled
        // minutes later used to report ~37 s). run_elapsed_ms stays for
        // older clients.
        duration_ms: (run.finished_at ?? Date.now()) - run.started_at,
        run_elapsed_ms: Date.now() - run.started_at,
      },
    },
  };
}

export function opShellCancel(args: Record<string, unknown>): RustResponse {
  const runId = args.run_id as string;
  const killKey = args.kill_key as string | undefined;
  const run = shellRuns.get(runId);
  if (!run) {
    throw new Error(`[not_found] Unknown run_id: ${runId}. Hint: run ids live only in the session that started them; start a new run with shell_run.`);
  }
  if (!killKey || killKey !== run.kill_key) {
    throw new Error(`[invalid_request] Missing or incorrect kill_key. Each shell process has a unique kill_key returned in the shell_run response. Provide kill_key to authorize cancellation.`);
  }
  if (run.running) {
    killTree(run.process);
    run.cancelled = true;
    run.running = false;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
  }
  return {
    status: "completed",
    result: {
      // Roadmap item 15 (P2): the kind named the tool that produced it.
      kind: "shell_cancel",
      data: {
        accepted: true,
        cleanup_complete: !run.running,
      },
    },
  };
}
