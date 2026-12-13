// The five example files the hosted viewer offers as ordinary downloads. Data only (no imports):
// the viewer, the output check (scripts/viewer-site.ts) and the tests all read this one list.
// A file is offered only when it exists in apps/viewer/samples/ at build time (see samples.ts).

export interface SampleSpec {
  /** File name in apps/viewer/samples/ and the name the browser saves the download under. */
  readonly file: string;
  readonly title: string;
  readonly description: string;
  readonly kind: "recording" | "run";
  /** Runs only: the run's final status. */
  readonly status?: "completed" | "stopped";
  /** Stopped runs only: why the run stopped. */
  readonly stopReason?: string;
}

export const sampleCatalogue: readonly SampleSpec[] = [
  {
    file: "pizza-order-recording.json",
    title: "Pizza Order: recording",
    description: "Filling in and submitting an order form.",
    kind: "recording",
  },
  {
    file: "pizza-order-run.json",
    title: "Pizza Order: completed run",
    description:
      "The recording replayed with different values; every step verified.",
    kind: "run",
    status: "completed",
  },
  {
    file: "todomvc-recording.json",
    title: "TodoMVC: recording",
    description: "Adding and completing items in the TodoMVC demo app.",
    kind: "recording",
  },
  {
    file: "todomvc-run-stopped.json",
    title: "TodoMVC: stopped run",
    description:
      "A run that stopped instead of guessing: the target was ambiguous (ambiguous_target).",
    kind: "run",
    status: "stopped",
    stopReason: "ambiguous_target",
  },
  {
    file: "wikipedia-search-run.json",
    title: "Wikipedia Search: completed run",
    description: "A search on Wikipedia, replayed with every step verified.",
    kind: "run",
    status: "completed",
  },
];
