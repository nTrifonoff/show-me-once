import { highlightBox, type Screenshot } from "@show-me-once/shared";
import { useEffect, useState, type ReactNode } from "react";

type Captured = Extract<Screenshot, { status: "captured" }>;

/**
 * One screenshot, decoded only while it is shown. The Blob URL is created from validated bytes and
 * revoked when the screenshot changes or the component unmounts. The highlight is placed in
 * percentages of the recorded viewport, so it scales with the rendered image; it appears only when
 * the record has geometry for it and the image decoded at its declared size.
 */
export function Shot({
  blob,
  screenshot,
  caption,
}: {
  blob: Blob;
  screenshot: Captured;
  caption: string;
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
  return (
    <figure className="shot">
      {state === "failed" ? (
        <p className="shot-message" role="alert">
          This screenshot could not be displayed: the image data could not be
          decoded at its recorded size.
        </p>
      ) : (
        <div className="shot-frame">
          {url !== undefined && (
            <img
              src={url}
              width={screenshot.image.width}
              height={screenshot.image.height}
              alt={`${caption}. Fields, entered text and recognized sensitive text are covered.`}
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
          {state === "ready" && box !== undefined && (
            <span
              className="shot-highlight"
              data-testid="highlight"
              style={{
                left: `${String(box.left)}%`,
                top: `${String(box.top)}%`,
                width: `${String(box.width)}%`,
                height: `${String(box.height)}%`,
              }}
            />
          )}
        </div>
      )}
      <figcaption className="shot-caption">
        <span className="strong">{caption}.</span>{" "}
        {box === undefined
          ? "No element highlight: the element's position is not available for this screenshot."
          : "The step's element is outlined."}{" "}
        Fields, entered text and recognized secrets, credentials and IP
        addresses are covered; other sensitive content can remain visible.
      </figcaption>
    </figure>
  );
}
