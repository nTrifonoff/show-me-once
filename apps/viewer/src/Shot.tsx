import {
  focusLayout,
  focusRegion,
  highlightBox,
  type Screenshot,
} from "@show-me-once/shared";
import { useEffect, useState, type ReactNode } from "react";
import type { ShotSource } from "./model.js";

type Captured = Extract<Screenshot, { status: "captured" }>;

/**
 * One screenshot, decoded only while it is shown. The Blob URL is created from validated bytes and
 * revoked when the screenshot changes or the component unmounts. The highlight is placed in
 * percentages of the recorded viewport, so it scales with the rendered image; it appears only when
 * the record has geometry for it and the image decoded at its declared size.
 *
 * When the element is small on a large page, the view is zoomed to a region that always contains
 * the whole highlight (`focusRegion`); "Full screenshot" shows the whole image. Without a highlight
 * there is nothing to zoom to and the full screenshot is shown.
 */
export function Shot({
  blob,
  screenshot,
  caption,
  source,
  full,
  onFull,
}: {
  blob: Blob;
  screenshot: Captured;
  caption: string;
  /** Which record the screenshot is evidence from. */
  source: ShotSource;
  /** Show the whole screenshot instead of the zoomed region. */
  full: boolean;
  onFull: (full: boolean) => void;
}): ReactNode {
  const [url, setUrl] = useState<string>();
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    setState("loading");
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [blob]);

  const box = highlightBox(screenshot.highlight, screenshot.viewport);
  const region =
    box === undefined ? undefined : focusRegion(box, screenshot.viewport);
  const layout =
    box === undefined || region === undefined || full
      ? undefined
      : focusLayout(box, region, screenshot.viewport);
  const drawn = layout?.highlight ?? box;
  return (
    <figure className={`shot shot-${source}`}>
      <div className="shot-head">
        <span className="shot-tag">
          {source === "run" ? "Run evidence" : "Recorded evidence"}
        </span>
        {region !== undefined && state !== "failed" && (
          <button
            type="button"
            className="link-button"
            onClick={() => {
              onFull(!full);
            }}
          >
            {full ? "Zoom to element" : "Full screenshot"}
          </button>
        )}
      </div>
      {state === "failed" ? (
        <p className="shot-message" role="alert">
          This screenshot could not be displayed: the image data could not be
          decoded at its recorded size.
        </p>
      ) : (
        <div
          className={layout === undefined ? "shot-frame" : "shot-frame focused"}
          style={
            layout === undefined
              ? undefined
              : { aspectRatio: layout.aspectRatio }
          }
        >
          {url !== undefined && (
            <img
              src={url}
              width={screenshot.image.width}
              height={screenshot.image.height}
              alt={`${caption}. Fields, entered text and recognized sensitive text are covered.`}
              style={
                layout === undefined
                  ? undefined
                  : {
                      width: `${String(layout.image.width)}%`,
                      left: `${String(layout.image.left)}%`,
                      top: `${String(layout.image.top)}%`,
                    }
              }
              onLoad={(event) => {
                const image = event.currentTarget;
                setState(
                  image.naturalWidth === screenshot.image.width &&
                    image.naturalHeight === screenshot.image.height
                    ? "ready"
                    : "failed",
                );
              }}
              onError={() => {
                setState("failed");
              }}
            />
          )}
          {state === "ready" && drawn !== undefined && (
            <span
              className="shot-highlight"
              data-testid="highlight"
              style={{
                left: `${String(drawn.left)}%`,
                top: `${String(drawn.top)}%`,
                width: `${String(drawn.width)}%`,
                height: `${String(drawn.height)}%`,
              }}
            />
          )}
        </div>
      )}
      <figcaption className="shot-caption">
        <span className="strong">{caption}.</span>{" "}
        {box === undefined
          ? "No element highlight: the element's position is not available for this screenshot."
          : layout === undefined
            ? "The step's element is outlined."
            : "Zoomed to the step's element, which is outlined."}{" "}
        Fields, entered text and recognized secrets, credentials and IP
        addresses are covered; other sensitive content can remain visible.
      </figcaption>
    </figure>
  );
}
