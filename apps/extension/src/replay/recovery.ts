import type { Run } from "@show-me-once/shared";
import { z } from "zod";
import { interruptRun } from "./run-state.js";

/**
 * Recovery after the service worker stopped during a run. Runs still marked running are ended as
 * interrupted (never resumed or repeated). A debugger session is detached only when it can be
 * attributed to such a run: the attachment record names that run and its tab. A record of a run
 * that ended, or one that does not parse, detaches nothing.
 */

export const runAttachmentSchema = z.strictObject({
  runId: z.uuid(),
  tabId: z.number().int().nonnegative(),
});
export type RunAttachment = z.infer<typeof runAttachmentSchema>;

export interface RecoveryDeps {
  loadAttachment(): Promise<unknown>;
  clearAttachment(): Promise<void>;
  /** Detaches this extension's debugger session from the tab (Chrome detaches only our own). */
  detach(tabId: number): Promise<void>;
  listRunning(): Promise<Run[]>;
  save(run: Run): Promise<void>;
  now(): Date;
}

export interface RecoveryReport {
  detachedTabId: number | undefined;
  interrupted: number;
}

export async function recoverRuns(deps: RecoveryDeps): Promise<RecoveryReport> {
  const running = await deps.listRunning();
  const stored = await deps.loadAttachment().catch(() => undefined);
  const attachment = runAttachmentSchema.safeParse(stored);
  let detachedTabId: number | undefined;
  if (
    attachment.success &&
    running.some((run) => run.id === attachment.data.runId)
  ) {
    await deps.detach(attachment.data.tabId).catch(() => undefined);
    detachedTabId = attachment.data.tabId;
  }
  if (stored !== undefined) await deps.clearAttachment().catch(() => undefined);
  let interrupted = 0;
  for (const run of running) {
    await deps.save(interruptRun(run, deps.now()));
    interrupted += 1;
  }
  return { detachedTabId, interrupted };
}
