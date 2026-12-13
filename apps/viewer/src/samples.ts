import type { SampleSpec } from "./sample-catalogue.js";

/** Where the sample files are looked up, relative to src/ (the glob in sample-files.ts). */
export const samplesFolder = "../samples/";

export interface AvailableSample {
  readonly spec: SampleSpec;
  /** Address of the static file in the built site. */
  readonly href: string;
}

/**
 * The catalogue entries whose file exists, in catalogue order. `urls` maps "<samplesFolder><file>"
 * to the address of that file; an entry without a file is left out, so no link is ever broken.
 * Files that are not in the catalogue are ignored.
 */
export function availableSamples(
  catalogue: readonly SampleSpec[],
  urls: Readonly<Record<string, string>>,
): AvailableSample[] {
  return catalogue.flatMap((spec) => {
    const href = urls[`${samplesFolder}${spec.file}`];
    return href === undefined ? [] : [{ spec, href }];
  });
}
