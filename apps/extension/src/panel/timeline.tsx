import {
  focusLayout,
  focusRegion,
  highlightBox,
  inputNamedAfterField,
  type InputDefinition,
  type Screenshot as ScreenshotRecord,
  type Step,
} from "@show-me-once/shared";
import {
  CornerDownLeft,
  Globe,
  ImageOff,
  ListChecks,
  Maximize2,
  MousePointerClick,
  ShieldLock,
  SquareCheck,
  TextCursorInput,
  TriangleExclamationPoint,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { getScreenshotBlob } from "../storage/db.js";
import {
  describeStep,
  isMarker,
  isWeakTarget,
  omissionText,
  shortUrl,
  withInputLabels,
} from "./text.js";

export function StepIcon({ step }: { step: Step }): ReactNode {
  const size = 16;
  switch (step.action.type) {
    case "click":
      return <MousePointerClick size={size} aria-hidden />;
    case "fill":
      return <TextCursorInput size={size} aria-hidden />;
    case "select":
      return <ListChecks size={size} aria-hidden />;
    case "check":
      return <SquareCheck size={size} aria-hidden />;
    case "press":
      return <CornerDownLeft size={size} aria-hidden />;
    case "navigate":
      return <Globe size={size} aria-hidden />;
    case "unsupported":
      return step.action.reason === "sensitive_field" ? (
        <ShieldLock size={size} aria-hidden />
      ) : (
        <TriangleExclamationPoint size={size} aria-hidden />
      );
  }
}

/** Which record a screenshot is evidence from. */
export type Evidence = "recorded" | "run";

/**
 * A sanitized screenshot from local storage with the target outlined. When the element is small on
 * a large page, the view is zoomed to a region that always contains the whole highlight; one
 * control switches to the full screenshot. Without a highlight the full screenshot is shown.
 *
 * `onEnlarge` adds an "Enlarge" control (and makes the image clickable) that opens the step's
 * screenshot in the preview tab. `fit` is that tab's view: the full screenshot first, sized to fit
 * the window.
 */
export function Screenshot({
  screenshot,
  load = getScreenshotBlob,
  evidence,
  caption,
  onEnlarge,
  fit = false,
}: {
  screenshot: ScreenshotRecord;
  load?: (assetId: string) => Promise<Blob | undefined>;
  evidence: Evidence;
  /** When a run screenshot was taken, for example "after this step passed". */
  caption?: string;
  onEnlarge?: () => void;
  fit?: boolean;
}): ReactNode {
  const [url, setUrl] = useState<string>();
  const [full, setFull] = useState(fit);
  const assetId =
    screenshot.status === "captured" ? screenshot.assetId : undefined;

  useEffect(() => {
    if (assetId === undefined) return;
    let objectUrl: string | undefined;
    let cancelled = false;
    void load(assetId).then((blob) => {
      if (cancelled || blob === undefined) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    });
    return () => {
      cancelled = true;
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [assetId, load]);

  if (screenshot.status === "omitted") {
    if (screenshot.reason === "not_applicable") return null;
    return (
      <p className="shot-missing">
        <ImageOff size={14} aria-hidden /> {omissionText[screenshot.reason]}
      </p>
    );
  }
  const source = evidence === "run" ? "Run" : "Recorded";
  const alt = `${source} screenshot, ${caption ?? "when this step was recorded"} (fields, entered values and recognized sensitive text covered)`;
  const box = highlightBox(screenshot.highlight, screenshot.viewport);
  const region =
    box === undefined ? undefined : focusRegion(box, screenshot.viewport);
  const layout =
    box === undefined || region === undefined || full
      ? undefined
      : focusLayout(box, region, screenshot.viewport);
  const drawn = layout?.highlight ?? box;
  const ratio =
    layout?.aspectRatio ??
    `${String(screenshot.image.width)} / ${String(screenshot.image.height)}`;
  const enlarge = url === undefined ? undefined : onEnlarge;
  const frame =
    url === undefined ? (
      <div className="shot-frame shot-loading" aria-hidden />
    ) : (
      <div
        className={`shot-frame${layout === undefined ? "" : " focused"}${enlarge === undefined ? "" : " zoomable"}`}
        title={enlarge === undefined ? undefined : "Click to enlarge"}
        onClick={enlarge}
        style={{
          ...(layout === undefined ? {} : { aspectRatio: layout.aspectRatio }),
          // Fitted: as wide as the area below the heading allows while its height (image plus
          // the frame's 3px of borders) still fits in that area.
          ...(fit
            ? { width: `min(100cqw, calc((100cqh - 3px) * (${ratio})))` }
            : {}),
        }}
      >
        <img
          src={url}
          alt={alt}
          style={
            layout === undefined
              ? undefined
              : {
                  width: `${String(layout.image.width)}%`,
                  left: `${String(layout.image.left)}%`,
                  top: `${String(layout.image.top)}%`,
                }
          }
        />
        {drawn !== undefined && (
          <span
            className="shot-highlight"
            data-testid="panel-highlight"
            style={{
              left: `${String(drawn.left)}%`,
              top: `${String(drawn.top)}%`,
              width: `${String(drawn.width)}%`,
              height: `${String(drawn.height)}%`,
            }}
          />
        )}
      </div>
    );
  return (
    <div className={`shot shot-${evidence}${fit ? " shot-fit" : ""}`}>
      <div className="shot-head">
        <span className="shot-tag">{source}</span>
        <span className="shot-caption">
          {[caption, box === undefined ? "no element position" : undefined]
            .filter((part) => part !== undefined)
            .join(" · ")}
        </span>
        {region !== undefined && (
          <button
            type="button"
            className="link-button shot-toggle"
            onClick={() => {
              setFull(!full);
            }}
          >
            {full ? "Zoom to element" : "Full screenshot"}
          </button>
        )}
        {enlarge !== undefined && (
          <button
            type="button"
            className="link-button shot-enlarge"
            aria-label={`Enlarge the ${source.toLowerCase()} screenshot in a new tab`}
            onClick={enlarge}
          >
            <Maximize2 size={12} aria-hidden /> Enlarge
          </button>
        )}
      </div>
      {fit ? <div className="shot-fit-area">{frame}</div> : frame}
    </div>
  );
}

/**
 * The input a "Fill in" step stands for, as a parameter (label and name, never a value). Other fill
 * steps already name their input in the title.
 */
export function InputRef({
  step,
  inputs,
}: {
  step: Step;
  inputs: readonly InputDefinition[];
}): ReactNode {
  const { action } = step;
  if (action.type !== "fill") return null;
  const input = inputs.find((candidate) => candidate.id === action.inputId);
  if (input === undefined || !inputNamedAfterField(input, action.target.name))
    return null;
  return (
    <p className="step-note">
      Input parameter <code className="param">{input.name}</code>
    </p>
  );
}

export function StepList({
  steps,
  inputs,
  live = false,
  onEnlarge,
}: {
  steps: readonly Step[];
  inputs: readonly InputDefinition[];
  live?: boolean;
  /** Opens a step's screenshot enlarged (saved recordings only). */
  onEnlarge?: (stepIndex: number) => void;
}): ReactNode {
  if (steps.length === 0)
    return (
      <p className="muted empty-steps">
        {live
          ? "Interact with the page. Steps appear here as you go."
          : "No steps."}
      </p>
    );
  return (
    <ol className="steps" aria-live={live ? "polite" : undefined}>
      {steps.map((step, index) => {
        const marker = isMarker(step);
        const navigation = step.effects?.navigation;
        return (
          <li key={step.id} className={marker ? "step step-marker" : "step"}>
            <span className="step-index">{index + 1}</span>
            <span className="step-icon">
              <StepIcon step={step} />
            </span>
            <div className="step-body">
              <p className="step-title">{describeStep(step, inputs)}</p>
              <InputRef step={step} inputs={inputs} />
              {marker && (
                <p className="step-note warn">
                  Replay will stop here. This interaction cannot be replayed.
                </p>
              )}
              {isWeakTarget(step) && (
                <p className="step-note warn">
                  Not unique on the page. Replay stops if it cannot tell the
                  elements apart.
                </p>
              )}
              {navigation !== undefined && (
                <p className="step-note">
                  Then {navigation.kind === "document" ? "opened" : "showed"}{" "}
                  {withInputLabels(shortUrl(navigation.displayUrl), inputs)}
                </p>
              )}
              {step.effects?.stateChanges?.map((change) => (
                <p className="step-note" key={change.property}>
                  {change.property} → {change.after ?? "removed"}
                </p>
              ))}
              <Screenshot
                screenshot={step.screenshot}
                evidence="recorded"
                {...(onEnlarge === undefined
                  ? {}
                  : {
                      onEnlarge: () => {
                        onEnlarge(index);
                      },
                    })}
              />
            </div>
          </li>
        );
      })}
    </ol>
  );
}
