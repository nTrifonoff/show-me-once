import { Download } from "lucide-react";
import type { ReactNode } from "react";
import type { AvailableSample } from "./samples.js";

/**
 * Example files as ordinary static downloads (the file is saved, not opened or fetched here); the
 * user then opens the saved file with the button above. Nothing is rendered without samples.
 */
export function SampleDownloads({
  samples,
}: {
  samples: readonly AvailableSample[];
}): ReactNode {
  if (samples.length === 0) return null;
  return (
    <section className="samples" aria-labelledby="samples-title">
      <h2 id="samples-title" className="samples-title">
        No file yet? Download an example
      </h2>
      <p className="muted small">
        Real exports made with the extension. Save one, then choose it with the
        button above.
      </p>
      <ul className="samples-list">
        {samples.map(({ spec, href }) => (
          <li key={spec.file}>
            <a href={href} download={spec.file} className="sample-link">
              <Download size={14} aria-hidden /> <span>{spec.title}</span>
            </a>
            <span className="muted small">{spec.description}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
