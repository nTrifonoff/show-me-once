import { availableSamples } from "./samples.js";
import { sampleCatalogue } from "./sample-catalogue.js";

// Vite resolves this at build time. `?url` makes each file a separate static asset (never inlined
// into the script: assetsInlineLimit is 0) whose address is a plain string; nothing is fetched.
// Keep the folder in step with samplesFolder.
const urls = import.meta.glob("../samples/*.json", {
  query: "?url",
  import: "default",
  eager: true,
});

/** The example files this build offers for download. Empty until the files are added. */
export const downloadableSamples = availableSamples(sampleCatalogue, urls);
