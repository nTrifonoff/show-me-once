import {
  assetId,
  parseRecording,
  parseRun,
  recordingSchema,
  runSchema,
  type Recording,
  type Run,
} from "@show-me-once/shared";
import type { SanitizedScreenshot } from "../recording/screenshot.js";

/**
 * Local persistence (IndexedDB, extension origin). The service worker is the only writer; the side
 * panel reads. Everything is validated when read back, since storage can hold data from older or
 * broken builds. Only sanitized screenshots can be stored (see SanitizedScreenshot).
 *
 * A run embeds the recording it ran, so it stays readable when the recording is renamed or
 * deleted; the recording's screenshots are kept while a run refers to them. Nothing is deleted
 * without an explicit request; a full disk is reported as `StorageError("quota_exceeded")`.
 */

const dbName = "show-me-once";
const dbVersion = 2;
const recordingsStore = "recordings";
const screenshotsStore = "screenshots";
const runsStore = "runs";
const runScreenshotsStore = "runScreenshots";

export class StorageError extends Error {
  constructor(readonly code: "quota_exceeded" | "failed") {
    super(code);
  }
}

let opening: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName, dbVersion);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(recordingsStore))
        db.createObjectStore(recordingsStore, { keyPath: "id" });
      if (!db.objectStoreNames.contains(screenshotsStore)) {
        const store = db.createObjectStore(screenshotsStore, { keyPath: "id" });
        store.createIndex("recordingId", "recordingId");
      }
      if (!db.objectStoreNames.contains(runsStore)) {
        const store = db.createObjectStore(runsStore, { keyPath: "id" });
        store.createIndex("recordingId", "recording.id");
      }
      if (!db.objectStoreNames.contains(runScreenshotsStore)) {
        const store = db.createObjectStore(runScreenshotsStore, {
          keyPath: "id",
        });
        store.createIndex("runId", "runId");
      }
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(new Error("indexeddb_open_failed"));
    };
  }).catch((error: unknown) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(new Error("indexeddb_request_failed"));
    };
  });
}

/** The distinct keys of an index (not the primary keys of its records). */
function indexKeys(index: IDBIndex): Promise<IDBValidKey[]> {
  return new Promise((resolve, reject) => {
    const keys: IDBValidKey[] = [];
    const request = index.openKeyCursor(null, "nextunique");
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) {
        resolve(keys);
        return;
      }
      keys.push(cursor.key);
      cursor.continue();
    };
    request.onerror = () => {
      reject(new StorageError("failed"));
    };
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };
    const fail = (): void => {
      reject(
        new StorageError(
          transaction.error?.name === "QuotaExceededError"
            ? "quota_exceeded"
            : "failed",
        ),
      );
    };
    transaction.onerror = fail;
    transaction.onabort = fail;
  });
}

// ---- Recordings ----

export interface RecordingList {
  recordings: Recording[];
  /** Stored entries that failed validation or have an unsupported version; never rendered. */
  unreadable: number;
}

export async function listRecordings(): Promise<RecordingList> {
  const db = await open();
  const values: unknown[] = await settle(
    db.transaction(recordingsStore).objectStore(recordingsStore).getAll(),
  );
  const recordings: Recording[] = [];
  let unreadable = 0;
  for (const value of values) {
    const parsed = parseRecording(value);
    if (parsed.ok) recordings.push(parsed.recording);
    else unreadable += 1;
  }
  recordings.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { recordings, unreadable };
}

export async function getRecording(
  id: string,
): Promise<Recording | "unreadable" | undefined> {
  const db = await open();
  const value: unknown = await settle(
    db.transaction(recordingsStore).objectStore(recordingsStore).get(id),
  );
  if (value === undefined) return undefined;
  const parsed = parseRecording(value);
  return parsed.ok ? parsed.recording : "unreadable";
}

export async function putRecording(recording: Recording): Promise<void> {
  const valid = recordingSchema.parse(recording);
  const db = await open();
  const transaction = db.transaction(recordingsStore, "readwrite");
  transaction.objectStore(recordingsStore).put(valid);
  await done(transaction);
}

/**
 * Deletes a recording, and its screenshots unless a saved run still shows them (they go with the
 * last such run), in one transaction.
 */
export async function deleteRecording(id: string): Promise<void> {
  const db = await open();
  const transaction = db.transaction(
    [recordingsStore, screenshotsStore, runsStore],
    "readwrite",
  );
  transaction.objectStore(recordingsStore).delete(id);
  const runs = await settle(
    transaction.objectStore(runsStore).index("recordingId").count(id),
  );
  if (runs === 0) deleteScreenshotsIn(transaction, id);
  await done(transaction);
}

// ---- Screenshots ----

interface StoredScreenshot {
  id: string;
  recordingId: string;
  mime: string;
  blob: Blob;
}

export async function putScreenshot(
  recordingId: string,
  screenshot: SanitizedScreenshot,
): Promise<void> {
  const record: StoredScreenshot = {
    id: screenshot.assetId,
    recordingId,
    mime: screenshot.mime,
    blob: screenshot.blob,
  };
  const db = await open();
  const transaction = db.transaction(screenshotsStore, "readwrite");
  transaction.objectStore(screenshotsStore).put(record);
  await done(transaction);
}

export async function getScreenshotBlob(id: string): Promise<Blob | undefined> {
  if (!assetId.safeParse(id).success) return undefined;
  const db = await open();
  const value: unknown = await settle(
    db.transaction(screenshotsStore).objectStore(screenshotsStore).get(id),
  );
  return imageBlob(value);
}

function deleteScreenshotsIn(
  transaction: IDBTransaction,
  recordingId: string,
): void {
  deleteIn(transaction, screenshotsStore, "recordingId", recordingId);
}

export async function deleteScreenshotsFor(recordingId: string): Promise<void> {
  const db = await open();
  const transaction = db.transaction(screenshotsStore, "readwrite");
  deleteScreenshotsIn(transaction, recordingId);
  await done(transaction);
}

/**
 * Removes screenshots of discarded or abandoned drafts: those whose recording does not exist and
 * that no saved run shows.
 */
export async function deleteOrphanScreenshots(
  keepRecordingId?: string,
): Promise<void> {
  const db = await open();
  const transaction = db.transaction(
    [recordingsStore, screenshotsStore, runsStore],
    "readwrite",
  );
  const saved = new Set(
    [
      ...(await settle(transaction.objectStore(recordingsStore).getAllKeys())),
      ...(await indexKeys(
        transaction.objectStore(runsStore).index("recordingId"),
      )),
    ].map(String),
  );
  const store = transaction.objectStore(screenshotsStore);
  const cursorRequest = store.openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (cursor === null) return;
    const value: unknown = cursor.value;
    const recordingId =
      typeof value === "object" && value !== null && "recordingId" in value
        ? String(value.recordingId)
        : "";
    if (!saved.has(recordingId) && recordingId !== keepRecordingId)
      cursor.delete();
    cursor.continue();
  };
  await done(transaction);
}

/** Number of stored screenshots (tests and diagnostics). */
export async function countScreenshots(): Promise<number> {
  const db = await open();
  return settle(
    db.transaction(screenshotsStore).objectStore(screenshotsStore).count(),
  );
}

// ---- Runs ----

export interface RunList {
  runs: Run[];
  /** Stored entries that failed validation or have an unsupported version; never rendered. */
  unreadable: number;
}

/** Saved runs, newest first; of one recording when `recordingId` is given. */
export async function listRuns(recordingId?: string): Promise<RunList> {
  const db = await open();
  const store = db.transaction(runsStore).objectStore(runsStore);
  const values: unknown[] = await settle(
    recordingId === undefined
      ? store.getAll()
      : store.index("recordingId").getAll(recordingId),
  );
  const runs: Run[] = [];
  let unreadable = 0;
  for (const value of values) {
    const parsed = parseRun(value);
    if (parsed.ok) runs.push(parsed.run);
    else unreadable += 1;
  }
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { runs, unreadable };
}

export async function getRun(
  id: string,
): Promise<Run | "unreadable" | undefined> {
  const db = await open();
  const value: unknown = await settle(
    db.transaction(runsStore).objectStore(runsStore).get(id),
  );
  if (value === undefined) return undefined;
  const parsed = parseRun(value);
  return parsed.ok ? parsed.run : "unreadable";
}

/** Saves a run record (validated). Throws StorageError, "quota_exceeded" when the disk is full. */
export async function putRun(run: Run): Promise<void> {
  const valid = runSchema.parse(run);
  const db = await open();
  const transaction = db.transaction(runsStore, "readwrite");
  transaction.objectStore(runsStore).put(valid);
  await done(transaction);
}

/**
 * Deletes a run and its screenshots, and the screenshots of its recording when that recording no
 * longer exists and no other run shows them.
 */
export async function deleteRun(id: string): Promise<void> {
  const db = await open();
  const transaction = db.transaction(
    [runsStore, runScreenshotsStore, recordingsStore, screenshotsStore],
    "readwrite",
  );
  const runs = transaction.objectStore(runsStore);
  const value: unknown = await settle(runs.get(id));
  runs.delete(id);
  deleteIn(transaction, runScreenshotsStore, "runId", id);
  const parsed = value === undefined ? undefined : parseRun(value);
  if (parsed?.ok === true) {
    const recordingId = parsed.run.recording.id;
    const [recording, others] = await Promise.all([
      settle(transaction.objectStore(recordingsStore).count(recordingId)),
      settle(runs.index("recordingId").count(recordingId)),
    ]);
    // `others` was counted after this run's delete was requested, in the same transaction.
    if (recording === 0 && others === 0)
      deleteScreenshotsIn(transaction, recordingId);
  }
  await done(transaction);
}

interface StoredRunScreenshot {
  id: string;
  runId: string;
  mime: string;
  blob: Blob;
}

export async function putRunScreenshot(
  runId: string,
  screenshot: SanitizedScreenshot,
): Promise<void> {
  const record: StoredRunScreenshot = {
    id: screenshot.assetId,
    runId,
    mime: screenshot.mime,
    blob: screenshot.blob,
  };
  const db = await open();
  const transaction = db.transaction(runScreenshotsStore, "readwrite");
  transaction.objectStore(runScreenshotsStore).put(record);
  await done(transaction);
}

export async function getRunScreenshotBlob(
  id: string,
): Promise<Blob | undefined> {
  if (!assetId.safeParse(id).success) return undefined;
  const db = await open();
  const value: unknown = await settle(
    db
      .transaction(runScreenshotsStore)
      .objectStore(runScreenshotsStore)
      .get(id),
  );
  return imageBlob(value);
}

/** Removes run screenshots whose run does not exist (a run that could not be saved). */
export async function deleteOrphanRunScreenshots(): Promise<void> {
  const db = await open();
  const transaction = db.transaction(
    [runsStore, runScreenshotsStore],
    "readwrite",
  );
  const saved = new Set(
    (await settle(transaction.objectStore(runsStore).getAllKeys())).map(String),
  );
  const cursorRequest = transaction
    .objectStore(runScreenshotsStore)
    .openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (cursor === null) return;
    const value: unknown = cursor.value;
    const runId =
      typeof value === "object" && value !== null && "runId" in value
        ? String(value.runId)
        : "";
    if (!saved.has(runId)) cursor.delete();
    cursor.continue();
  };
  await done(transaction);
}

function deleteIn(
  transaction: IDBTransaction,
  storeName: string,
  indexName: string,
  key: string,
): void {
  const store = transaction.objectStore(storeName);
  const cursorRequest = store
    .index(indexName)
    .openKeyCursor(IDBKeyRange.only(key));
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (cursor === null) return;
    store.delete(cursor.primaryKey);
    cursor.continue();
  };
}

function imageBlob(value: unknown): Blob | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "blob" in value &&
    value.blob instanceof Blob &&
    (value.blob.type === "image/webp" || value.blob.type === "image/jpeg")
  )
    return value.blob;
  return undefined;
}
