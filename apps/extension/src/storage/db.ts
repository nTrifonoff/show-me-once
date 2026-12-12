import {
  assetId,
  parseRecording,
  recordingSchema,
  type Recording,
} from "@show-me-once/shared";
import type { SanitizedScreenshot } from "../recording/screenshot.js";

/**
 * Local persistence (IndexedDB, extension origin). The service worker is the only writer; the side
 * panel reads. Everything is validated when read back, since storage can hold data from older or
 * broken builds. Only sanitized screenshots can be stored (see SanitizedScreenshot).
 */

const dbName = "show-me-once";
const dbVersion = 1;
const recordingsStore = "recordings";
const screenshotsStore = "screenshots";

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

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };
    transaction.onerror = () => {
      reject(new Error("indexeddb_transaction_failed"));
    };
    transaction.onabort = () => {
      reject(new Error("indexeddb_transaction_aborted"));
    };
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

/** Deletes a recording and its screenshots in one transaction. */
export async function deleteRecording(id: string): Promise<void> {
  const db = await open();
  const transaction = db.transaction(
    [recordingsStore, screenshotsStore],
    "readwrite",
  );
  transaction.objectStore(recordingsStore).delete(id);
  deleteScreenshotsIn(transaction, id);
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

function deleteScreenshotsIn(
  transaction: IDBTransaction,
  recordingId: string,
): void {
  const index = transaction.objectStore(screenshotsStore).index("recordingId");
  const cursorRequest = index.openKeyCursor(IDBKeyRange.only(recordingId));
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (cursor === null) return;
    transaction.objectStore(screenshotsStore).delete(cursor.primaryKey);
    cursor.continue();
  };
}

export async function deleteScreenshotsFor(recordingId: string): Promise<void> {
  const db = await open();
  const transaction = db.transaction(screenshotsStore, "readwrite");
  deleteScreenshotsIn(transaction, recordingId);
  await done(transaction);
}

/** Removes screenshots of discarded or abandoned drafts: those whose recording does not exist. */
export async function deleteOrphanScreenshots(
  keepRecordingId?: string,
): Promise<void> {
  const db = await open();
  const transaction = db.transaction(
    [recordingsStore, screenshotsStore],
    "readwrite",
  );
  const saved = new Set(
    (await settle(transaction.objectStore(recordingsStore).getAllKeys())).map(
      String,
    ),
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
