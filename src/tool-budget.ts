import { AsyncLocalStorage } from "node:async_hooks";
import type { CortexClient } from "./client.js";
import type { JobReport } from "./types.js";

export const TOOL_DEADLINE_MS = 55_000;
const WAIT_DEADLINE_MS = 50_000;
// Leave time for cooperative aborts, preparing the result and handing it to the transport.
const RESULT_RESERVE_MS = 2_000;
const SEND_RESERVE_MS = 500;
const WAIT_TOOLS = new Set(["cortex_wait_and_get_report", "cortex_analyze_observable"]);

interface ToolWork {
  signal: AbortSignal;
  remainingMs(): number;
  waitExpired(): boolean;
}

const work = new AsyncLocalStorage<ToolWork>();
const deadlineError = () => new DOMException("Cortex tool deadline exceeded", "TimeoutError");

export async function runToolWithinBudget<T>(
  name: string,
  lifetime: AbortSignal,
  postRemainingMs: number | undefined,
  allowLongStdioWaits: boolean,
  run: () => Promise<T>,
): Promise<T> {
  lifetime.throwIfAborted();
  const waiting = WAIT_TOOLS.has(name);
  const deadlineMs = waiting ? WAIT_DEADLINE_MS : TOOL_DEADLINE_MS;
  const totalMs = postRemainingMs === undefined
    ? deadlineMs
    : Math.min(deadlineMs, postRemainingMs - (TOOL_DEADLINE_MS - deadlineMs));
  const bounded = !(waiting && allowLongStdioWaits && postRemainingMs === undefined);
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const cutoff = totalMs - SEND_RESERVE_MS;
  if (bounded && cutoff <= 0) throw deadlineError();

  const controller = new AbortController();
  const signal = AbortSignal.any([lifetime, controller.signal]);
  const remainingMs = () => {
    const remaining = bounded ? Math.max(0, totalMs - RESULT_RESERVE_MS - elapsed()) : Infinity;
    if (remaining === 0) controller.abort(deadlineError());
    return signal.aborted ? 0 : remaining;
  };
  const scope: ToolWork = {
    signal,
    remainingMs,
    waitExpired: () => {
      remainingMs();
      return controller.signal.aborted && !lifetime.aborted;
    },
  };

  let stopWork: ReturnType<typeof setTimeout> | undefined;
  let stopReply: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(lifetime.reason);
      lifetime.addEventListener("abort", cancel, { once: true });
      if (bounded) {
        stopWork = setTimeout(() => controller.abort(deadlineError()), Math.max(0, totalMs - RESULT_RESERVE_MS));
        stopReply = setTimeout(() => {
          controller.abort(deadlineError());
          reject(controller.signal.reason);
        }, cutoff);
      }
    });
    const result = await Promise.race([interrupted, work.run(scope, run)]);
    if (bounded && elapsed() >= cutoff) throw deadlineError();
    return result;
  } finally {
    clearTimeout(stopWork);
    clearTimeout(stopReply);
    if (cancel) lifetime.removeEventListener("abort", cancel);
  }
}

/** Check the monotonic clock before each operation, even if timers are delayed. */
export function toolWorkSignal(): AbortSignal | undefined {
  const scope = work.getStore();
  scope?.remainingMs();
  return scope?.signal;
}

export async function waitForToolReport(
  client: CortexClient,
  jobId: string,
  timeout: number,
): Promise<JobReport | undefined> {
  const scope = work.getStore();
  const remainingSeconds = Math.floor((scope?.remainingMs() ?? Infinity) / 1000);
  if (scope?.signal.aborted && !scope.waitExpired()) scope.signal.throwIfAborted();
  if (remainingSeconds < 1) return undefined;
  try {
    return await client.waitAndGetReport(jobId, Math.min(timeout, remainingSeconds));
  } catch (error) {
    if (scope?.waitExpired()) return undefined;
    throw error;
  }
}
