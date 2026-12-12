import type {
  InputDefinition,
  Screenshot as ScreenshotRecord,
  Step,
} from "@show-me-once/shared";
import {
  CornerDownLeft,
  Globe,
  ImageOff,
  ListChecks,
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

/** A sanitized screenshot from local storage, with the target outlined. */
export function Screenshot({
  screenshot,
  load = getScreenshotBlob,
  alt = "Page when this step was recorded (sensitive areas covered)",
}: {
  screenshot: ScreenshotRecord;
  load?: (assetId: string) => Promise<Blob | undefined>;
  alt?: string;
}): ReactNode {
  const [url, setUrl] = useState<string>();
  const [expanded, setExpanded] = useState(false);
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
  if (url === undefined)
    return <div className="shot shot-loading" aria-hidden />;
  const { highlight, viewport } = screenshot;
  return (
    <button
      type="button"
      className={expanded ? "shot shot-expanded" : "shot"}
      onClick={() => {
        setExpanded(!expanded);
      }}
      aria-label={expanded ? "Collapse screenshot" : "Expand screenshot"}
    >
      <img src={url} alt={alt} />
      {highlight !== null && (
        <span
          className="shot-highlight"
          style={{
            left: `${String((highlight.x / viewport.width) * 100)}%`,
            top: `${String((highlight.y / viewport.height) * 100)}%`,
            width: `${String((highlight.width / viewport.width) * 100)}%`,
            height: `${String((highlight.height / viewport.height) * 100)}%`,
          }}
        />
      )}
    </button>
  );
}

export function StepList({
  steps,
  inputs,
  live = false,
}: {
  steps: readonly Step[];
  inputs: readonly InputDefinition[];
  live?: boolean;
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
                  {shortUrl(navigation.displayUrl)}
                </p>
              )}
              {step.effects?.stateChanges?.map((change) => (
                <p className="step-note" key={change.property}>
                  {change.property} → {change.after ?? "removed"}
                </p>
              ))}
              <Screenshot screenshot={step.screenshot} />
            </div>
          </li>
        );
      })}
    </ol>
  );
}
