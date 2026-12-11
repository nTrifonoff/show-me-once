import { describe, expect, it, vi } from "vitest";
import {
  createAgentAuthorization,
  type AuthorizationDeps,
  type TabSnapshot,
} from "./agent-authorization.js";

const fixture = "http://127.0.0.1:4178/cdp-spike.html";
const loaded: TabSnapshot = { url: fixture, status: "complete" };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** In-memory store shared across instances (as chrome.storage.session is across worker restarts). */
function setup(
  options: {
    getTab?: AuthorizationDeps["getTab"];
    save?: (tabId: number) => Promise<void>;
    stored?: { value: number | undefined };
  } = {},
) {
  const stored = options.stored ?? { value: undefined };
  const revoked = vi.fn();
  const authorization = createAgentAuthorization({
    store: {
      load: () => Promise.resolve(stored.value),
      save: async (tabId) => {
        await options.save?.(tabId);
        stored.value = tabId;
      },
      clear: () => {
        stored.value = undefined;
        return Promise.resolve();
      },
    },
    getTab: options.getTab ?? (() => Promise.resolve(loaded)),
    isExpectedPage: (url) => new URL(url).pathname === "/cdp-spike.html",
    onRevokedByChange: revoked,
  });
  return { authorization, stored, revoked };
}

describe("agent authorization", () => {
  it("authorizes a loaded, unchanged fixture tab and keeps it across a worker restart", async () => {
    const first = setup();
    expect(await first.authorization.authorize(7)).toEqual({
      authorized: true,
    });
    // Another tab's navigation does not affect it.
    await first.authorization.tabChanged(8, "loading");
    expect(await first.authorization.current()).toBe(7);
    // A fresh instance (service-worker restart) over the same storage still sees it.
    const restarted = setup({ stored: first.stored });
    expect(await restarted.authorization.current()).toBe(7);
  });

  it("fails closed when the tab reloads, even to completion, while the page is being checked", async () => {
    const check = deferred<TabSnapshot | undefined>();
    const { authorization, stored } = setup({ getTab: () => check.promise });
    const outcome = authorization.authorize(7);
    void authorization.tabChanged(7, "loading");
    check.resolve(loaded); // the reload already finished: the snapshot alone looks valid
    expect(await outcome).toEqual({
      authorized: false,
      reason: "target_changed",
    });
    expect(stored.value).toBeUndefined();
  });

  it("fails closed when the tab navigates while the authorization is being saved", async () => {
    const saveStarted = deferred<undefined>();
    const saving = deferred<undefined>();
    const { authorization, stored } = setup({
      save: () => {
        saveStarted.resolve(undefined);
        return saving.promise;
      },
    });
    const outcome = authorization.authorize(7);
    await saveStarted.promise; // the page check passed; the save is in flight
    void authorization.tabChanged(7, "url_changed");
    saving.resolve(undefined);
    expect(await outcome).toEqual({
      authorized: false,
      reason: "target_changed",
    });
    expect(stored.value).toBeUndefined();
    expect(await authorization.current()).toBeUndefined();
  });

  it("fails closed when the tab closes during authorization", async () => {
    const check = deferred<TabSnapshot | undefined>();
    const { authorization, stored } = setup({ getTab: () => check.promise });
    const outcome = authorization.authorize(7);
    void authorization.tabChanged(7, "removed");
    check.resolve(undefined);
    expect((await outcome).authorized).toBe(false);
    expect(stored.value).toBeUndefined();
  });

  it("never lets an authorization in progress overwrite a later revocation", async () => {
    const check = deferred<TabSnapshot | undefined>();
    const { authorization, stored } = setup({ getTab: () => check.promise });
    const outcome = authorization.authorize(7);
    const revocation = authorization.revoke();
    check.resolve(loaded);
    expect(await outcome).toEqual({ authorized: true });
    expect(await revocation).toBe(7);
    expect(stored.value).toBeUndefined();
  });

  it("refuses a tab that is still loading, another page, or a missing tab", async () => {
    for (const [tab, reason] of [
      [{ url: fixture, status: "loading" }, "target_changed"],
      [
        { url: "http://127.0.0.1:4178/", status: "complete" },
        "target_page_mismatch",
      ],
      [{ url: undefined, status: "complete" }, "target_page_mismatch"],
      [undefined, "target_page_mismatch"],
    ] as const) {
      const { authorization, stored } = setup({
        getTab: () => Promise.resolve(tab),
      });
      expect(await authorization.authorize(7)).toEqual({
        authorized: false,
        reason,
      });
      expect(stored.value).toBeUndefined();
    }
  });

  it("revokes on a change of the authorized tab and reports it once", async () => {
    const { authorization, stored, revoked } = setup();
    await authorization.authorize(7);
    await authorization.tabChanged(7, "loading");
    expect(stored.value).toBeUndefined();
    expect(revoked).toHaveBeenCalledExactlyOnceWith(7, "loading");
    await authorization.tabChanged(7, "loading");
    expect(revoked).toHaveBeenCalledOnce();
  });

  describe("revalidate (after foreground preparation)", () => {
    const changedDuringPreparation = {
      reason: "target_changed",
      dispatch: "none",
    };

    it("passes for the same authorized, unchanged fixture tab", async () => {
      const { authorization } = setup();
      await authorization.authorize(7);
      const generation = authorization.navigationGeneration(7);
      await expect(
        authorization.revalidate(7, generation),
      ).resolves.toBeUndefined();
    });

    it("stops when the tab navigated during preparation, even if it was authorized again since", async () => {
      const { authorization } = setup();
      await authorization.authorize(7);
      const generation = authorization.navigationGeneration(7);
      await authorization.tabChanged(7, "loading");
      await authorization.authorize(7);
      await expect(
        authorization.revalidate(7, generation),
      ).rejects.toMatchObject(changedDuringPreparation);
    });

    it("stops when the authorization was revoked or moved to another tab", async () => {
      const { authorization } = setup();
      await authorization.authorize(7);
      const generation = authorization.navigationGeneration(7);
      await authorization.revoke();
      await expect(
        authorization.revalidate(7, generation),
      ).rejects.toMatchObject(changedDuringPreparation);
      await authorization.authorize(8);
      await expect(
        authorization.revalidate(7, generation),
      ).rejects.toMatchObject(changedDuringPreparation);
    });

    it("stops when the tab no longer shows the expected page, or is gone", async () => {
      const page = { tab: loaded as TabSnapshot | undefined };
      const { authorization } = setup({
        getTab: () => Promise.resolve(page.tab),
      });
      await authorization.authorize(7);
      const generation = authorization.navigationGeneration(7);
      page.tab = { url: "http://127.0.0.1:4178/", status: "complete" };
      await expect(
        authorization.revalidate(7, generation),
      ).rejects.toMatchObject(changedDuringPreparation);
      page.tab = undefined;
      await expect(
        authorization.revalidate(7, generation),
      ).rejects.toMatchObject(changedDuringPreparation);
    });

    it("sees a revocation requested while the page is being checked", async () => {
      const check = deferred<TabSnapshot | undefined>();
      const tab = {
        next: (): Promise<TabSnapshot | undefined> => Promise.resolve(loaded),
      };
      const { authorization } = setup({ getTab: () => tab.next() });
      await authorization.authorize(7);
      const generation = authorization.navigationGeneration(7);
      tab.next = () => check.promise;
      const revalidated = authorization.revalidate(7, generation);
      void authorization.revoke();
      check.resolve(loaded);
      await expect(revalidated).rejects.toMatchObject(changedDuringPreparation);
    });
  });

  it("a targeted revocation leaves a newer authorization for another tab alone", async () => {
    const { authorization, stored } = setup();
    await authorization.authorize(8);
    expect(await authorization.revoke(7)).toBeUndefined();
    expect(stored.value).toBe(8);
    expect(await authorization.revoke(8)).toBe(8);
    expect(stored.value).toBeUndefined();
  });
});
