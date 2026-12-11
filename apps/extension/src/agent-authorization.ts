// Agent target authorization (M0b): one explicitly authorized tab. Fails closed when the tab navigates,
// reloads or closes while an authorization is in progress, and never lets an authorization overwrite
// a revocation that arrived after it.
//
// - Tab events bump a per-tab navigation generation synchronously, before any await, so an authorization
//   that started earlier sees the change even if the navigation also finished in the meantime.
// - Every read and write of the stored authorization runs through one serialized queue, so a check-then-save
//   cannot interleave with a revocation, and a revocation requested later always runs later.
// - The generations live in memory only: they guard operations in flight, which do not outlive the service
//   worker. The stored authorization itself (chrome.storage.session) survives worker and server restarts.

import { StopError } from "./cdp/stop.js";

export type AuthorizationRefusal = "target_page_mismatch" | "target_changed";

export type AuthorizeOutcome =
  { authorized: true } | { authorized: false; reason: AuthorizationRefusal };

export type TabChange = "loading" | "url_changed" | "removed";

export interface TabSnapshot {
  url: string | undefined;
  status: string | undefined;
}

export interface AuthorizationStore {
  load(): Promise<number | undefined>;
  save(tabId: number): Promise<void>;
  clear(): Promise<void>;
}

export interface AuthorizationDeps {
  store: AuthorizationStore;
  /** Undefined when the tab does not exist or cannot be read. */
  getTab(tabId: number): Promise<TabSnapshot | undefined>;
  isExpectedPage(url: string): boolean;
  /** Called after a stored authorization was removed because its tab changed. */
  onRevokedByChange(tabId: number, change: TabChange): void;
}

export interface AgentAuthorization {
  /** Call synchronously from tabs.onUpdated (loading or URL change) and tabs.onRemoved. */
  tabChanged(tabId: number, change: TabChange): Promise<void>;
  authorize(tabId: number): Promise<AuthorizeOutcome>;
  /**
   * Removes the authorization (only if it is still for `onlyTab`, when given); resolves to the tab
   * whose authorization was removed, if any.
   */
  revoke(onlyTab?: number): Promise<number | undefined>;
  /** The authorized tab, read in order with pending authorizations and revocations. */
  current(): Promise<number | undefined>;
  /** Changes whenever tabChanged is called for the tab; compare two readings to detect a change. */
  navigationGeneration(tabId: number): number;
  /**
   * After asynchronous preparation (activation, focus): throws StopError target_changed unless `tabId`
   * still shows the expected page, is still the authorized tab, and has not changed since `generation`.
   */
  revalidate(tabId: number, generation: number): Promise<void>;
}

export function createAgentAuthorization(
  deps: AuthorizationDeps,
): AgentAuthorization {
  const generations = new Map<number, number>();
  let queue: Promise<unknown> = Promise.resolve();

  const generation = (tabId: number): number => generations.get(tabId) ?? 0;
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.catch(() => undefined);
    return result;
  };

  return {
    tabChanged(tabId, change) {
      generations.set(tabId, generation(tabId) + 1);
      return serialize(async () => {
        if ((await deps.store.load()) !== tabId) return;
        await deps.store.clear();
        deps.onRevokedByChange(tabId, change);
      });
    },
    authorize(tabId) {
      const started = generation(tabId);
      const changed = (): boolean => generation(tabId) !== started;
      return serialize(async (): Promise<AuthorizeOutcome> => {
        const tab = await deps.getTab(tabId);
        if (changed() || tab?.status === "loading")
          return { authorized: false, reason: "target_changed" };
        if (
          tab?.url === undefined ||
          tab.status !== "complete" ||
          !deps.isExpectedPage(tab.url)
        )
          return { authorized: false, reason: "target_page_mismatch" };
        await deps.store.save(tabId);
        if (changed()) {
          // The tab changed while saving: the saved authorization would outlive its document.
          await deps.store.clear();
          return { authorized: false, reason: "target_changed" };
        }
        return { authorized: true };
      });
    },
    revoke(onlyTab) {
      return serialize(async () => {
        const previous = await deps.store.load();
        if (previous === undefined) return undefined;
        if (onlyTab !== undefined && previous !== onlyTab) return undefined;
        await deps.store.clear();
        return previous;
      });
    },
    current() {
      return serialize(() => deps.store.load());
    },
    navigationGeneration: generation,
    async revalidate(tabId, since) {
      const tab = await deps.getTab(tabId);
      const expectedPage =
        tab?.url !== undefined && deps.isExpectedPage(tab.url);
      // Read last and in queue order, so a revocation requested meanwhile is seen.
      const authorized = await serialize(() => deps.store.load());
      if (!expectedPage || authorized !== tabId || generation(tabId) !== since)
        throw new StopError(
          "target_changed",
          "none",
          "authorization or page changed during preparation",
        );
    },
  };
}
