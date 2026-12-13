import type { Run } from "@show-me-once/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  workerToPanelSchema,
  type NoticeCode,
  type PanelCommand,
  type PanelState,
} from "../recording/messages.js";
import {
  runToPanelSchema,
  type RunCommand,
  type RunToPanel,
} from "../replay/messages.js";
import { runErrorNotices } from "./run-text.js";
import { errorNotices } from "./text.js";

/** Run updates: the latest run seen (live or just finished), rejections and notices. */
export interface RunChannel {
  run: Run | undefined;
  rejection: Extract<RunToPanel, { type: "run_rejected" }> | undefined;
  notice:
    | (Extract<RunToPanel, { type: "run_notice" }> & { serial: number })
    | undefined;
}

export interface Notice {
  code: NoticeCode;
  recordingId?: string;
  /** Distinguishes repeated notices with the same code. */
  serial: number;
}

/** Connection to the service worker: validated state snapshots, notices, and commands. */
export function useWorker(): {
  state: PanelState | undefined;
  notice: Notice | undefined;
  runs: RunChannel;
  send: (command: PanelCommand | RunCommand) => void;
  dismiss: () => void;
  clearSuccessNotices: () => void;
  clearRejection: () => void;
} {
  const [state, setState] = useState<PanelState>();
  const [notice, setNotice] = useState<Notice>();
  const [runs, setRuns] = useState<RunChannel>({
    run: undefined,
    rejection: undefined,
    notice: undefined,
  });
  const portRef = useRef<chrome.runtime.Port | undefined>(undefined);

  useEffect(() => {
    let closed = false;
    let serial = 0;
    const connect = (): void => {
      const port = chrome.runtime.connect({ name: "panel" });
      portRef.current = port;
      port.onMessage.addListener((raw: unknown) => {
        const run = runToPanelSchema.safeParse(raw);
        if (run.success) {
          const message = run.data;
          serial += 1;
          const tag = serial;
          setRuns((previous) =>
            message.type === "run"
              ? { ...previous, run: message.run, rejection: undefined }
              : message.type === "run_rejected"
                ? { ...previous, rejection: message }
                : { ...previous, notice: { ...message, serial: tag } },
          );
          return;
        }
        const parsed = workerToPanelSchema.safeParse(raw);
        if (!parsed.success) return;
        if (parsed.data.type === "state") setState(parsed.data.state);
        else {
          serial += 1;
          const { code, recordingId } = parsed.data;
          setNotice(
            recordingId === undefined
              ? { code, serial }
              : { code, recordingId, serial },
          );
        }
      });
      // The service worker can be stopped by Chrome; reconnecting wakes it and restores state.
      port.onDisconnect.addListener(() => {
        if (!closed) setTimeout(connect, 200);
      });
    };
    connect();
    return () => {
      closed = true;
      portRef.current?.disconnect();
    };
  }, []);

  const send = useCallback((command: PanelCommand | RunCommand) => {
    portRef.current?.postMessage(command);
  }, []);
  const dismiss = useCallback(() => {
    setNotice(undefined);
  }, []);
  /** Clears confirmations ("Run deleted.") once they are stale; errors stay until dismissed. */
  const clearSuccessNotices = useCallback(() => {
    setNotice((previous) =>
      previous !== undefined && errorNotices.has(previous.code)
        ? previous
        : undefined,
    );
    setRuns((previous) =>
      previous.notice === undefined || runErrorNotices.has(previous.notice.code)
        ? previous
        : { ...previous, notice: undefined },
    );
  }, []);
  const clearRejection = useCallback(() => {
    setRuns((previous) => ({ ...previous, rejection: undefined }));
  }, []);
  return {
    state,
    notice,
    runs,
    send,
    dismiss,
    clearSuccessNotices,
    clearRejection,
  };
}

export interface TargetTab {
  id: number;
  title: string;
  url: string;
  recordable: boolean;
}

/**
 * The tab a recording would start in: the active tab of this panel's window, or an explicit
 * `?tabId=` (developer and test use when the panel is opened as a page).
 */
export function useTargetTab(): TargetTab | undefined {
  const [tab, setTab] = useState<TargetTab>();
  useEffect(() => {
    const explicit = Number(new URLSearchParams(location.search).get("tabId"));
    const describe = (value: chrome.tabs.Tab | undefined): void => {
      if (value?.id === undefined) {
        setTab(undefined);
        return;
      }
      const url = value.url ?? "";
      setTab({
        id: value.id,
        title: value.title ?? "",
        url,
        recordable: /^https?:\/\//.test(url),
      });
    };
    const refresh = async (): Promise<void> => {
      try {
        if (Number.isInteger(explicit) && explicit > 0) {
          describe(await chrome.tabs.get(explicit));
          return;
        }
        const current = await chrome.windows.getCurrent();
        const [active] = await chrome.tabs.query({
          active: true,
          windowId: current.id,
        });
        describe(active);
      } catch {
        setTab(undefined);
      }
    };
    void refresh();
    const onChange = (): void => {
      void refresh();
    };
    chrome.tabs.onActivated.addListener(onChange);
    chrome.tabs.onUpdated.addListener(onChange);
    return () => {
      chrome.tabs.onActivated.removeListener(onChange);
      chrome.tabs.onUpdated.removeListener(onChange);
    };
  }, []);
  return tab;
}
