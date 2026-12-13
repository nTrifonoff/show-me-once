import {
  focusLayout,
  focusRegion,
  highlightBox,
  type Screenshot,
} from "@show-me-once/shared";
import { Maximize2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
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
 *
 * "Enlarge" (or a click on the screenshot) opens the same decoded image, whole and with the same
 * outline, in a modal dialog fitted to the window. Escape or Close closes it and focus returns to
 * the Enlarge control.
 */
export function Shot({
  blob,
  screenshot,
  title,
  caption,
  source,
  full,
  onFull,
}: {
  blob: Blob;
  screenshot: Captured;
  /** The step, as the enlarged view's heading. */
  title: string;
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
  const tag = source === "run" ? "Run evidence" : "Recorded evidence";
  const dialog = useRef<HTMLDialogElement>(null);
  const enlargeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  // The enlarged copy is rendered (and decoded) only while the dialog is open.
  const [enlarged, setEnlarged] = useState(false);
  useEffect(() => {
    if (enlarged && dialog.current?.open === false) dialog.current.showModal();
  }, [enlarged]);
  const enlarge = (): void => {
    setEnlarged(true);
  };
  const ratio = `${String(screenshot.image.width)} / ${String(screenshot.image.height)}`;
  return (
    <>
      <figure className={`shot shot-${source}`}>
        <div className="shot-head">
          <span className="shot-tag">{tag}</span>
          {state === "ready" && (
            <button
              ref={enlargeButton}
              type="button"
              className="link-button shot-enlarge"
              aria-haspopup="dialog"
              onClick={enlarge}
            >
              <Maximize2 size={13} aria-hidden /> Enlarge
            </button>
          )}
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
            className={`shot-frame${layout === undefined ? "" : " focused"}${state === "ready" ? " zoomable" : ""}`}
            title={state === "ready" ? "Click to enlarge" : undefined}
            onClick={state === "ready" ? enlarge : undefined}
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
      {enlarged && state === "ready" && url !== undefined && (
        <dialog
          ref={dialog}
          className="lightbox"
          aria-labelledby={titleId}
          data-testid="lightbox"
          onClose={() => {
            setEnlarged(false);
            enlargeButton.current?.focus();
          }}
          onClick={(event) => {
            // A click on the backdrop (the dialog itself, outside its content) closes it.
            if (event.target === event.currentTarget)
              event.currentTarget.close();
          }}
        >
          <div className="lightbox-head">
            <span className="shot-tag">{tag}</span>
            <h2 className="lightbox-title" id={titleId}>
              {title}
            </h2>
            <button
              type="button"
              className="button"
              onClick={() => {
                dialog.current?.close();
              }}
            >
              Close
            </button>
          </div>
          <div
            className="shot-frame lightbox-frame"
            style={{
              width: `min(100%, calc((100vh - 9rem) * (${ratio})))`,
            }}
          >
            <img
              src={url}
              width={screenshot.image.width}
              height={screenshot.image.height}
              alt={`${caption}, enlarged. Fields, entered text and recognized sensitive text are covered.`}
            />
            {box !== undefined && (
              <span
                className="shot-highlight"
                data-testid="lightbox-highlight"
                style={{
                  left: `${String(box.left)}%`,
                  top: `${String(box.top)}%`,
                  width: `${String(box.width)}%`,
                  height: `${String(box.height)}%`,
                }}
              />
            )}
          </div>
          <p className="shot-caption">
            {caption}. The whole screenshot
            {box === undefined ? "" : "; the step's element is outlined"}.
            Escape closes this view.
          </p>
        </dialog>
      )}
    </>
  );
}
