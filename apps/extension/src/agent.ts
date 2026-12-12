import {
  limits,
  type AgentOutcome,
  type CatalogEntry,
  type Recording,
} from "@show-me-once/shared";
import type { RunOutcome } from "./replay/service.js";

/**
 * What an agent may learn about recordings and runs. Catalog entries describe a recording by its
 * name, start origin, step count and input definitions (no values exist in a recording); run
 * outcomes carry ids, counts and fixed vocabularies only.
 */

export function catalogEntry(recording: Recording): CatalogEntry {
  return {
    recordingId: recording.id,
    name: recording.name,
    origin: webOrigin(recording.start.displayUrl),
    steps: recording.steps.length,
    inputs: recording.inputs,
  };
}

/** The start page's origin when it is an http(s) page; agents never see the path or query. */
function webOrigin(displayUrl: string): string | null {
  try {
    const url = new URL(displayUrl);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

export function toAgentOutcome(outcome: RunOutcome): AgentOutcome {
  if (outcome.kind === "rejected")
    return {
      kind: "rejected",
      reason: outcome.reason,
      inputErrors: outcome.inputErrors.slice(0, limits.inputs),
      ...(outcome.unexpected ? { unexpectedArguments: true } : {}),
    };
  const { run } = outcome;
  // The runner returns finished runs only.
  if (run.status === "running") return { kind: "error" };
  return {
    kind: "run",
    run: {
      runId: run.id,
      status: run.status,
      steps: {
        total: run.steps.length,
        passed: run.steps.filter((step) => step.status === "passed").length,
      },
      saved: outcome.saved,
      stop: run.stop,
    },
  };
}
