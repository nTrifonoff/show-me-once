import { runSchema } from "@show-me-once/shared";
import { z } from "zod";

/**
 * Run messages between the side panel and the service worker (Port "panel"). Run values go from
 * the panel to the worker only; nothing sent back carries a value or page text.
 */

const count = z.number().int().nonnegative();

export const runCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("run_start"),
    recordingId: z.uuid(),
    /** Values by input name; validated against the recording before anything runs. */
    values: z.record(z.string().max(64), z.unknown()),
    /** The panel's window: the run's tab opens there. */
    windowId: count,
  }),
  z.strictObject({ type: z.literal("run_stop") }),
  z.strictObject({ type: z.literal("run_delete"), runId: z.uuid() }),
]);
export type RunCommand = z.infer<typeof runCommandSchema>;

export const runRejections = [
  "busy",
  "recording_not_found",
  "recording_unreadable",
  "invalid_inputs",
  "no_start_url",
  "tab_open_failed",
  "storage_full",
  "storage_failed",
] as const;
export type RunRejection = (typeof runRejections)[number];

export const runInputErrors = [
  "missing",
  "unexpected",
  "not_string",
  "too_long",
  "multiline",
  "control_characters",
] as const;

export const runNoticeCodes = [
  "run_saved_late",
  "run_save_failed",
  "run_deleted",
  "run_delete_failed",
] as const;
export type RunNoticeCode = (typeof runNoticeCodes)[number];

export const runToPanelSchema = z.discriminatedUnion("type", [
  /** The run in progress or just finished, as it is (or will be) saved. */
  z.strictObject({ type: z.literal("run"), run: runSchema }),
  z.strictObject({
    type: z.literal("run_rejected"),
    reason: z.enum(runRejections),
    /** Error by input name (names come from the recording, never values). */
    inputErrors: z
      .array(
        z.strictObject({
          name: z.string().max(64),
          error: z.enum(runInputErrors),
        }),
      )
      .max(200),
    tooLarge: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("run_notice"),
    code: z.enum(runNoticeCodes),
    runId: z.uuid(),
  }),
]);
export type RunToPanel = z.infer<typeof runToPanelSchema>;
