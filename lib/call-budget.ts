/**
 * One tool call must answer before the MCP client gives up on it. Common
 * clients stop waiting after about 240 s and drop the whole response, run_id
 * and output included, while the command keeps running unseen.
 */
const DEFAULT_MAX_CALL_S = 225;

/** Longest one tool call may run, in seconds (VENIRA_MAX_CALL_S, 10..600). */
export function maxCallSeconds(): number {
  const value = Number(process.env.VENIRA_MAX_CALL_S);
  return Number.isFinite(value) && value >= 10 ? Math.min(value, 600) : DEFAULT_MAX_CALL_S;
}

/** Longest wait inside one call; leaves time to build and send the response. */
export function maxWaitSeconds(): number {
  return maxCallSeconds() - 5;
}

/** A requested wait in seconds, clamped to [0, cap]. Non-numbers mean no wait. */
export function clampWaitSeconds(value: unknown, cap: number = maxWaitSeconds()): number {
  const seconds = Number(value ?? 0);
  return Number.isFinite(seconds) ? Math.min(Math.max(0, seconds), Math.max(0, cap)) : 0;
}
