// Checks of one sample export file against its catalogue entry (apps/viewer/src/sample-catalogue.ts):
// the export parser's verdict, the expected kind and outcome, the size limit, and a text scan of the
// record. Used by sample-check.test.ts on every file in apps/viewer/samples/. A text scan cannot
// show that a screenshot is free of personal data: every sample screenshot is inspected by hand.
import { exportLimits, parseExport } from "../packages/shared/src/index.js";
import type { SampleSpec } from "../apps/viewer/src/sample-catalogue.ts";

/** Problems with the text of one sample file; empty when it matches its catalogue entry. */
export function sampleProblems(spec: SampleSpec, text: string): string[] {
  if (new TextEncoder().encode(text).length > exportLimits.fileBytes)
    return ["larger than the viewer opens"];
  const parsed = parseExport(text);
  if (!parsed.ok) return [`not a valid export (${parsed.error})`];
  const { content } = parsed.value;
  const problems: string[] = [];
  if (content.kind !== spec.kind)
    problems.push(`is a ${content.kind}, expected a ${spec.kind}`);
  if (content.kind === "run") {
    const { run } = content;
    if (run.status !== spec.status)
      problems.push(`run is ${run.status}, expected ${String(spec.status)}`);
    if (run.stop?.reason !== spec.stopReason)
      problems.push(
        `stop reason is ${run.stop?.reason ?? "none"}, expected ${spec.stopReason ?? "none"}`,
      );
    if (spec.status === "completed") {
      const unverified = run.steps.filter((step) => step.status !== "passed");
      if (unverified.length > 0)
        problems.push(`${String(unverified.length)} steps did not pass`);
    }
  }
  // The record only: screenshots are base64 and are inspected by hand.
  const record = JSON.stringify(content);
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(record))
    problems.push("an IPv4 address in the record");
  if (/[A-Za-z]:\\|\/Users\/|\/home\//.test(record))
    problems.push("a local path in the record");
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(record))
    problems.push("an e-mail address in the record");
  return problems;
}
