import {
  clipScreened,
  destinationDisplay,
  destinationEvidence,
  limits,
  sanitizeUrl,
  screenText,
  screenTyped,
  screenTypedUrl,
  type EndReason,
  type TypedValue,
} from "@show-me-once/shared";
import type { RunGate } from "../run-gate.js";
import {
  deleteOrphanScreenshots,
  deleteRecording,
  deleteScreenshotsFor,
  putRecording,
  putScreenshot,
} from "../storage/db.js";
import {
  contentEventSchema,
  contentMessageSchema,
  panelCommandSchema,
  structuralKeys,
  typedLimits,
  type ContentEvent,
  type NoticeCode,
  type PanelCommand,
  type PanelState,
  type WorkerToPanel,
} from "./messages.js";
import { captureStep } from "./screenshot.js";
import {
  addMarker,
  applyEvent,
  attachDocument,
  markUnrecordable,
  recorderStateSchema,
  setScreenshot,
  toRecording,
  type NewId,
  type PageInfo,
  type RecorderState,
  type Session,
  type WorkerEvent,
} from "./state.js";

/**
 * Service-worker side of recording. Owns the lifecycle state, checkpoints it to
 * chrome.storage.session (memory-backed) after every change, holds the shared run gate while
 * recording, and serializes every mutation through one queue so events are applied in order.
 */

export interface GateMeta {
  tabId: number;
  /** page: spike page; run and agent: replays started from the panel or by an agent. */
  source: "page" | "agent" | "recording" | "run";
}

const stateKey = "recorder";
const contentScriptId = "show-me-once-recorder";
const contentScriptFile = "content.js";

const newId: NewId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
/** Calling an extension API resets the worker's idle timer (Chrome 110+). */
const keepAliveMs = 20_000;

/**
 * Values typed into non-sensitive text fields during the current recording, keyed by the fill
 * event that opened the editing session (`documentId:seq`). Memory only: never checkpointed,
 * persisted, logged or sent to the panel. A worker restart loses it, and with it the ability to
 * screen later pages, so a recording with inputs then ends as interrupted.
 */
interface TypedStore {
  sessionId: string;
  latest: Map<string, string>;
  inputOf: Map<string, string>;
}

const editKey = (documentId: string, seq: number): string =>
  `${documentId}:${String(seq)}`;

export interface Recorder {
  /** Resolves once state from before a service-worker restart has been restored. */
  ready: Promise<void>;
}

/** `onLibraryChanged` runs after a recording was saved or deleted (agent tools follow the library). */
export function createRecorder(
  gate: RunGate<GateMeta>,
  onLibraryChanged: () => void,
): Recorder {
  let state: RecorderState = { phase: "idle" };
  let queue: Promise<unknown> = Promise.resolve();
  let releaseGate: (() => void) | undefined;
  /** Changes on any activation, focus or navigation change relevant to screenshots. */
  let epoch = 0;
  let typed: TypedStore | undefined;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  const panels = new Set<chrome.runtime.Port>();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  const session = (): Session | undefined =>
    state.phase === "idle" ? undefined : state.session;
  const recording = (): Session | undefined =>
    state.phase === "recording" ? state.session : undefined;

  function holdWorker(on: boolean): void {
    if (on && keepAlive === undefined)
      keepAlive = setInterval(() => {
        void chrome.runtime.getPlatformInfo();
      }, keepAliveMs);
    if (!on && keepAlive !== undefined) {
      clearInterval(keepAlive);
      keepAlive = undefined;
    }
  }

  /** Typed values to screen for; a value typed into several inputs is attributed to none. */
  function typedValues(): TypedValue[] {
    if (typed === undefined) return [];
    const owners = new Map<string, Set<string | null>>();
    for (const [key, value] of typed.latest) {
      if (value.trim() === "") continue;
      const set = owners.get(value) ?? new Set<string | null>();
      set.add(typed.inputOf.get(key) ?? null);
      owners.set(value, set);
    }
    return [...owners].map(([value, set]) => {
      const [only] = set;
      return {
        value,
        inputId: set.size === 1 && typeof only === "string" ? only : null,
      };
    });
  }

  /**
   * Every string from the page, screened for typed values, then validated again. New text in
   * effects is attributed to the input of its editing session; text of an editing session without
   * one input (a value shared by several inputs) is dropped as evidence.
   */
  function screenEvent(
    event: ContentEvent,
    documentId: string,
  ): WorkerEvent | undefined {
    const screened = screenContent(event);
    if (screened?.kind !== "effects") return screened;
    const { textAppeared, ...rest } = screened.effects;
    const attributed = (textAppeared ?? []).flatMap(({ edit, scope }) => {
      const inputId = typed?.inputOf.get(editKey(documentId, edit));
      return inputId === undefined ? [] : [{ inputId, scope }];
    });
    return {
      kind: "effects",
      ref: screened.ref,
      effects:
        attributed.length > 0 ? { ...rest, textAppeared: attributed } : rest,
    };
  }

  function screenContent(
    event: ContentEvent,
  ):
    | Exclude<WorkerEvent, { kind: "effects" }>
    | Extract<ContentEvent, { kind: "effects" }>
    | undefined {
    const values = typedValues();
    if (event.kind === "navigation")
      return {
        kind: "navigation",
        cause: event.cause,
        sameDocument: event.sameDocument,
        destination:
          event.url === null
            ? null
            : (() => {
                const url = screenDestination(event.url, values);
                return url === undefined
                  ? null
                  : {
                      displayUrl: url.display,
                      verifyUrl: url.evidence,
                      inputDependent: url.inputDependent,
                    };
              })(),
      };
    if (values.length === 0) return event;
    const screen = (value: unknown, key?: string): unknown => {
      if (typeof value === "string")
        return key === "href"
          ? clipScreened(screenTypedUrl(value, values).url, limits.url)
          : clipScreened(
              screenTyped(value, values).text,
              key === "selector" ? 500 : limits.text,
            );
      if (Array.isArray(value)) return value.map((item) => screen(item));
      if (typeof value === "object" && value !== null)
        return Object.fromEntries(
          Object.entries(value).map(([name, item]) => [
            name,
            structuralKeys.has(name) ? item : screen(item, name),
          ]),
        );
      return value;
    };
    const parsed = contentEventSchema.safeParse(screen(event));
    return parsed.success && parsed.data.kind !== "navigation"
      ? parsed.data
      : undefined;
  }

  /**
   * Display form (see destinationDisplay: exact typed values become input references, other query
   * values blank); verification evidence (destinationEvidence: other values kept); executable only
   * when nothing was removed and the URL did not depend on typed values (a different input would
   * lead elsewhere).
   */
  function screenDestination(
    raw: string,
    values: readonly TypedValue[] = typedValues(),
  ):
    | {
        display: string;
        evidence: string | null;
        executable: string | null;
        inputDependent: boolean;
      }
    | undefined {
    const url = sanitizeUrl(raw);
    if (url === undefined) return undefined;
    const inputDependent = screenTypedUrl(raw, values).changed;
    // A sensitive value never reaches the worker, so a URL cannot be checked for it: after one
    // was typed, no URL is kept as a fixed destination.
    const sensitiveTyped =
      recording()?.steps.some(
        (draft) =>
          draft.step.action.type === "unsupported" &&
          draft.step.action.reason === "sensitive_field",
      ) === true;
    // Replay verifies destinations by recomputing this form with the run's values.
    const display = destinationDisplay(raw, values);
    if (display === undefined) return undefined;
    // Kept parameter values could hold the sensitive value, which cannot be checked for here.
    const evidence = sensitiveTyped
      ? null
      : (destinationEvidence(raw, values, limits.url) ?? null);
    return {
      display,
      evidence,
      executable: inputDependent || sensitiveTyped ? null : url.executable,
      inputDependent,
    };
  }

  async function commit(next: RecorderState): Promise<void> {
    state = next;
    try {
      await chrome.storage.session.set({ [stateKey]: next });
    } catch {
      console.warn("[show-me-once recorder] checkpoint failed");
    }
    void broadcastState();
  }

  // ---- Gate ----

  function acquireGate(tabId: number): boolean {
    if (gate.active() !== undefined) return false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    void gate.run({ tabId, source: "recording" }, () => held);
    if (gate.active()?.source !== "recording") return false;
    releaseGate = release;
    return true;
  }

  function freeGate(): void {
    releaseGate?.();
    releaseGate = undefined;
  }

  // ---- Panel ----

  async function panelState(): Promise<PanelState> {
    if (state.phase === "idle") return { phase: "idle" };
    const current = state.session;
    let tabActive: boolean;
    try {
      tabActive = (await chrome.tabs.get(current.tabId)).active;
    } catch {
      tabActive = false;
    }
    return {
      phase: state.phase,
      recordingId: current.id,
      tabId: current.tabId,
      startedAt: current.startedAt,
      start: {
        displayUrl: current.start.displayUrl,
        title: current.start.title,
      },
      end: state.phase === "review" ? state.end : null,
      page: current.page,
      tabActive,
      steps: current.steps.map((draft) => draft.step),
      inputs: current.inputs,
    };
  }

  async function broadcastState(): Promise<void> {
    if (panels.size === 0) return;
    const message: WorkerToPanel = { type: "state", state: await panelState() };
    for (const port of panels) port.postMessage(message);
  }

  function notify(code: NoticeCode, recordingId?: string): void {
    const message: WorkerToPanel =
      recordingId === undefined
        ? { type: "notice", code }
        : { type: "notice", code, recordingId };
    for (const port of panels) port.postMessage(message);
  }

  // ---- Lifecycle ----

  async function start(tabId: number): Promise<void> {
    if (state.phase !== "idle") {
      notify("busy");
      return;
    }
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      notify("tab_not_found");
      return;
    }
    const url = sanitizeUrl(tab.url ?? "");
    if (url === undefined) {
      notify("not_recordable");
      return;
    }
    if (!acquireGate(tabId)) {
      notify("busy");
      return;
    }
    const sessionId = crypto.randomUUID();
    typed = { sessionId, latest: new Map(), inputOf: new Map() };
    holdWorker(true);
    try {
      await registerContentScript();
      epoch += 1;
      await commit({
        phase: "recording",
        session: {
          id: sessionId,
          tabId,
          windowId: tab.windowId,
          startedAt: Date.now(),
          start: {
            displayUrl: url.display,
            url: url.executable,
            title: screenTitle(tab.title),
          },
          document: null,
          pendingNavigation: null,
          page: "unavailable",
          steps: [],
          inputs: [],
        },
      });
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: [contentScriptFile],
      });
    } catch {
      await unregisterContentScript();
      freeGate();
      typed = undefined;
      holdWorker(false);
      await commit({ phase: "idle" });
      notify("not_recordable");
    }
  }

  async function end(reason: EndReason): Promise<void> {
    const current = recording();
    if (current === undefined) return;
    // Everything persisted was screened when it arrived: the typed values are no longer needed.
    typed = undefined;
    holdWorker(false);
    await commit({ phase: "review", session: current, end: reason });
    freeGate();
    await unregisterContentScript();
    if (current.document !== null) {
      chrome.tabs
        .sendMessage(
          current.tabId,
          { type: "recorder/stop", sessionId: current.id },
          { documentId: current.document.id, frameId: 0 },
        )
        .catch(() => undefined);
    }
  }

  async function save(
    command: Extract<PanelCommand, { type: "save" }>,
  ): Promise<void> {
    if (state.phase !== "review") return;
    const outcome = toRecording(state.session, state.end, {
      name: command.name,
      labels: new Map(command.inputs.map((input) => [input.id, input.label])),
      createdAt: new Date(),
      extensionVersion: chrome.runtime.getManifest().version,
    });
    if (!outcome.ok) {
      notify(outcome.error === "invalid" ? "save_failed" : outcome.error);
      return;
    }
    try {
      await putRecording(outcome.recording);
    } catch {
      notify("save_failed");
      return;
    }
    await commit({ phase: "idle" });
    notify("saved", outcome.recording.id);
    onLibraryChanged();
    void deleteOrphanScreenshots().catch(() => undefined);
  }

  async function discard(): Promise<void> {
    if (state.phase !== "review") return;
    const id = state.session.id;
    await commit({ phase: "idle" });
    await deleteScreenshotsFor(id).catch(() => undefined);
    notify("discarded");
  }

  async function remove(recordingId: string): Promise<void> {
    try {
      await deleteRecording(recordingId);
      notify("deleted", recordingId);
      onLibraryChanged();
    } catch {
      notify("delete_failed");
    }
  }

  async function handleCommand(command: PanelCommand): Promise<void> {
    switch (command.type) {
      case "start":
        return start(command.tabId);
      case "stop":
        return end("stopped");
      case "save":
        return save(command);
      case "discard":
        return discard();
      case "delete":
        return remove(command.recordingId);
      case "show_tab": {
        const current = session();
        if (current === undefined) return;
        try {
          await chrome.tabs.update(current.tabId, { active: true });
          await chrome.windows.update(current.windowId, { focused: true });
        } catch {
          notify("tab_not_found");
        }
        return;
      }
    }
  }

  // ---- Content script ----

  async function registerContentScript(): Promise<void> {
    await unregisterContentScript();
    await chrome.scripting.registerContentScripts([
      {
        id: contentScriptId,
        matches: ["<all_urls>"],
        js: [contentScriptFile],
        runAt: "document_start",
        allFrames: false,
        persistAcrossSessions: false,
      },
    ]);
  }

  async function unregisterContentScript(): Promise<void> {
    try {
      await chrome.scripting.unregisterContentScripts({
        ids: [contentScriptId],
      });
    } catch {
      // Not registered.
    }
  }

  function pageOf(sender: chrome.runtime.MessageSender): PageInfo | undefined {
    const url = screenDestination(sender.url ?? "");
    if (url === undefined) return undefined;
    // No per-step title: result pages often repeat typed text in their title.
    return { displayUrl: url.display, title: null };
  }

  /** Accepts only the top frame of the recorded tab. */
  function fromRecordedTab(
    current: Session,
    sender: chrome.runtime.MessageSender,
  ): sender is chrome.runtime.MessageSender & { documentId: string } {
    return (
      sender.id === chrome.runtime.id &&
      sender.tab?.id === current.tabId &&
      sender.frameId === 0 &&
      typeof sender.documentId === "string"
    );
  }

  async function handleContent(
    raw: unknown,
    sender: chrome.runtime.MessageSender,
  ): Promise<unknown> {
    const parsed = contentMessageSchema.safeParse(raw);
    const current = recording();
    if (!parsed.success || current === undefined) return { active: false };
    if (!fromRecordedTab(current, sender)) return { active: false };
    const message = parsed.data;
    const page = pageOf(sender);

    switch (message.type) {
      case "recorder/hello": {
        // A sensitive value typed in another document never reached the worker, so nothing from
        // this document (URL, names, screenshots) could be screened for it: stop before reading it.
        if (sensitiveTypedOutside(current, sender.documentId)) {
          await end("privacy_stop");
          return { active: false };
        }
        if (page === undefined) {
          await commit({
            phase: "recording",
            session: markUnrecordable(
              current,
              lastPage(current),
              Date.now(),
              newId,
            ),
          });
          return { active: false };
        }
        epoch += 1;
        await commit({
          phase: "recording",
          session: attachDocument(
            current,
            {
              documentId: sender.documentId,
              navigationType: message.navigationType,
              seq: message.seq,
              url: screenDestination(sender.url ?? ""),
              page,
              at: Date.now(),
            },
            newId,
          ),
        });
        return {
          active: true,
          sessionId: current.id,
          typed: [
            ...new Set(typedValues().map((typedValue) => typedValue.value)),
          ],
        };
      }
      case "recorder/event": {
        if (message.sessionId !== current.id || page === undefined) return {};
        const event = screenEvent(message.event, sender.documentId);
        if (event === undefined) {
          // Could not be screened into a valid step: stop rather than drop or keep it unscreened.
          await end("interrupted");
          return {};
        }
        const { session: next, outcome } = applyEvent(
          current,
          {
            documentId: sender.documentId,
            seq: message.seq,
            event,
            at: Date.now(),
            page,
          },
          newId,
        );
        switch (outcome.kind) {
          case "applied": {
            const last = next.steps.at(-1)?.step.action;
            if (event.kind === "fill" && last?.type === "fill")
              typed?.inputOf.set(
                editKey(sender.documentId, message.seq),
                last.inputId,
              );
            await commit({ phase: "recording", session: next });
            return {};
          }
          case "duplicate":
          case "stale":
            return {};
          case "gap":
            await end("interrupted");
            return {};
          case "limit":
            await end("stopped");
            notify("step_limit");
            return {};
        }
        return {};
      }
      case "recorder/capture": {
        if (message.sessionId !== current.id) return {};
        const draft = current.steps.find(
          (candidate) =>
            candidate.source?.documentId === sender.documentId &&
            candidate.source.seq === message.seq,
        );
        if (draft === undefined) return {};
        // A sensitive value typed in an earlier document never left that page, so this document
        // cannot be checked for it.
        if (sensitiveTypedOutside(current, sender.documentId)) {
          await commit({
            phase: "recording",
            session: setScreenshot(current, draft.step.id, {
              status: "omitted",
              reason: "privacy_context_unavailable",
            }),
          });
          return {};
        }
        const result = await captureStep({
          tabId: current.tabId,
          windowId: current.windowId,
          documentId: sender.documentId,
          sessionId: current.id,
          seq: message.seq,
          before: message.measurement,
          epoch: () => epoch,
          newAssetId: () => `sc_${crypto.randomUUID()}`,
        });
        let screenshot = result.screenshot;
        if (result.asset !== undefined) {
          try {
            await putScreenshot(current.id, result.asset);
          } catch {
            screenshot = { status: "omitted", reason: "storage_failed" };
          }
        }
        // The state may have moved on (stopped) while capturing: update whichever phase holds it.
        const latest = session();
        if (latest?.id !== current.id || state.phase === "idle") return {};
        await commit({
          ...state,
          session: setScreenshot(latest, draft.step.id, screenshot),
        });
        return {};
      }
      case "recorder/value": {
        if (message.sessionId !== current.id || typed?.sessionId !== current.id)
          return {};
        typed.latest.set(
          editKey(sender.documentId, message.seq),
          message.value,
        );
        let total = 0;
        for (const value of typed.latest.values()) total += value.length;
        if (
          typed.latest.size > typedLimits.values ||
          total > typedLimits.totalLength
        ) {
          // Dropping values would let later pages repeat them unscreened.
          await end("privacy_stop");
          notify("privacy_limit");
        }
        return {};
      }
      case "recorder/privacy":
        if (message.sessionId === current.id) {
          await end("privacy_stop");
          notify("privacy_limit");
        }
        return {};
      case "recorder/lost":
        if (message.sessionId === current.id) await end("interrupted");
        return {};
    }
  }

  /** A sensitive value was typed in a document other than `documentId`. */
  function sensitiveTypedOutside(
    current: Session,
    documentId: string,
  ): boolean {
    return current.steps.some(
      (draft) =>
        draft.step.action.type === "unsupported" &&
        draft.step.action.reason === "sensitive_field" &&
        draft.source !== null &&
        draft.source.documentId !== documentId,
    );
  }

  function lastPage(current: Session): PageInfo {
    return (
      current.steps.at(-1)?.step.page ?? {
        displayUrl: current.start.displayUrl,
        title: current.start.title,
      }
    );
  }

  // ---- Browser events ----

  chrome.tabs.onRemoved.addListener((tabId) => {
    const sessionId = recording()?.id;
    void enqueue(async () => {
      const latest = recording();
      if (latest?.tabId === tabId && latest.id === sessionId)
        await end("tab_closed");
    });
  });

  chrome.tabs.onActivated.addListener((info) => {
    if (session()?.windowId === info.windowId) epoch += 1;
    void broadcastState();
  });
  chrome.windows.onFocusChanged.addListener(() => {
    epoch += 1;
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    const current = recording();
    if (current?.tabId !== tabId) return;
    if (changeInfo.status === "loading" || changeInfo.url !== undefined)
      epoch += 1;
    if (changeInfo.status !== "complete") return;
    const sessionId = current.id;
    // A page the content script cannot run in (browser pages, the Web Store) never says hello.
    void enqueue(async () => {
      const latest = recording();
      if (latest?.tabId !== tabId || latest.id !== sessionId) return;
      try {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          func: () => true,
        });
      } catch {
        await commit({
          phase: "recording",
          session: markUnrecordable(
            latest,
            lastPage(latest),
            Date.now(),
            newId,
          ),
        });
      }
    });
  });

  // A tab or window created to host a navigation started from the recorded tab (target=_blank,
  // window.open, "open in new tab"). Unlike tabs.onCreated's openerTabId, which Chrome also sets
  // for a blank tab opened with Ctrl+T while the recorded tab is active, this event only fires
  // for navigations that come from the page.
  chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
    const current = recording();
    if (current?.tabId !== details.sourceTabId) return;
    const sessionId = current.id;
    void enqueue(async () => {
      const latest = recording();
      if (latest?.id !== sessionId) return;
      await commit({
        phase: "recording",
        session: addMarker(
          latest,
          "new_tab",
          lastPage(latest),
          Date.now(),
          newId,
        ),
      });
    });
  });

  chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
    // Recorder messages come from web pages in tabs; extension pages (spike page) use their own.
    if (
      sender.tab === undefined ||
      sender.url?.startsWith(chrome.runtime.getURL("")) === true ||
      typeof raw !== "object" ||
      raw === null ||
      !("type" in raw) ||
      typeof raw.type !== "string" ||
      !raw.type.startsWith("recorder/")
    )
      return false;
    void ready
      .then(() => enqueue(() => handleContent(raw, sender)))
      .then(sendResponse, () => {
        sendResponse({ active: false });
      });
    return true;
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (
      port.name !== "panel" ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.url?.startsWith(chrome.runtime.getURL("")) !== true
    )
      return;
    panels.add(port);
    port.onDisconnect.addListener(() => panels.delete(port));
    port.onMessage.addListener((raw: unknown) => {
      const parsed = panelCommandSchema.safeParse(raw);
      if (!parsed.success) return;
      void ready.then(() => enqueue(() => handleCommand(parsed.data)));
    });
    void ready.then(() => broadcastState());
  });

  // ---- Restore after a service-worker restart ----

  const ready = enqueue(async () => {
    let stored: unknown;
    try {
      stored = (await chrome.storage.session.get(stateKey))[stateKey];
    } catch {
      stored = undefined;
    }
    const parsed = recorderStateSchema.safeParse(stored);
    if (stored === undefined || !parsed.success) {
      state = { phase: "idle" };
      if (stored !== undefined) await commit(state);
      await unregisterContentScript();
      await deleteOrphanScreenshots().catch(() => undefined);
      return;
    }
    state = parsed.data;
    if (state.phase === "recording") {
      // Recording continues only if the gate can be held again and no typed value was lost with
      // the old worker (later pages could not be screened for it); later events must continue the
      // recorded document's sequence exactly, otherwise the recording ends as interrupted.
      if (
        state.session.inputs.length > 0 ||
        !acquireGate(state.session.tabId)
      ) {
        await end("interrupted");
        return;
      }
      typed = {
        sessionId: state.session.id,
        latest: new Map(),
        inputOf: new Map(),
      };
      holdWorker(true);
    } else {
      const keep = state.phase === "review" ? state.session.id : undefined;
      await deleteOrphanScreenshots(keep).catch(() => undefined);
    }
  });

  return { ready };
}

function screenTitle(title: string | undefined): string | null {
  if (title === undefined) return null;
  const screened = screenText(title);
  return screened === "" ? null : screened;
}
