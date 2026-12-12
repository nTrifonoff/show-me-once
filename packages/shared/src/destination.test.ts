import { describe, expect, it } from "vitest";
import {
  compareDestination,
  destinationDisplay,
  destinationEvidence,
  destinationVerifiable,
  displayPath,
} from "./destination.js";
import { inputReference, type TypedValue } from "./typed.js";

const q = "in_00000001";
const other = "in_00000002";
const ref = inputReference(q);

/** As recording builds the evidence, and as replay checks the actual destination. */
const recorded = (raw: string, values: TypedValue[]): string => {
  const display = destinationDisplay(raw, values);
  if (display === undefined) throw new Error("not a destination");
  return display;
};
const verify = (
  recordedDisplay: string,
  actualRaw: string,
  values: TypedValue[],
) => compareDestination(recordedDisplay, destinationDisplay(actualRaw, values));

describe("destinationDisplay", () => {
  it("keeps an exact typed query value as a reference, blanks other values", () => {
    expect(
      recorded("https://shop.example/search?q=laptop&page=2", [
        { value: "laptop", inputId: q },
      ]),
    ).toBe(`https://shop.example/search?q=${ref}&page=`);
  });

  it("uses [typed] for a value that only contains the typed text", () => {
    expect(
      recorded("https://shop.example/search?q=laptop+deals", [
        { value: "laptop", inputId: q },
      ]),
    ).toBe("https://shop.example/search?q=[typed]");
    expect(
      recorded("https://en.wikipedia.org/wiki/Nikola_Tesla_(inventor)", [
        { value: "Nikola Tesla", inputId: q },
      ]),
    ).toBe("https://en.wikipedia.org/wiki/[typed]");
  });

  it("references an exact path segment (spaces, _ + - equivalent, case-insensitive)", () => {
    expect(
      recorded("https://en.wikipedia.org/wiki/Nikola_Tesla", [
        { value: "nikola tesla", inputId: q },
      ]),
    ).toBe(`https://en.wikipedia.org/wiki/${ref}`);
  });

  it("screens fragment routes and fragment parameters", () => {
    expect(
      recorded("https://app.example/#/search/laptop?sort=asc&term=laptop", [
        { value: "laptop", inputId: q },
      ]),
    ).toBe(`https://app.example/#/search/${ref}?sort=&term=${ref}`);
    expect(recorded("https://todo.example/#/active", [])).toBe(
      "https://todo.example/#/active",
    );
  });

  it("removes sensitive parameters and never keeps their values", () => {
    expect(
      recorded("https://a.example/cb?token=laptop&q=laptop", [
        { value: "laptop", inputId: q },
      ]),
    ).toBe(`https://a.example/cb?q=${ref}`);
  });

  it("does not let a page URL forge a reference", () => {
    const display = recorded(
      `https://a.example/x/%7B%7B${q}%7D%7D#/${encodeURIComponent(ref)}`,
      [],
    );
    expect(display).not.toContain(ref);
  });

  it("gives the path of a display form", () => {
    expect(displayPath(`https://a.example/p/${ref}?q=#/x`)).toBe(
      `https://a.example/p/${ref}`,
    );
  });
});

describe("compareDestination (replay)", () => {
  const recordedSearch = recorded("https://shop.example/search?q=laptop", [
    { value: "laptop", inputId: q },
  ]);
  const run = [{ value: "monitor", inputId: q }];

  it("1: accepts the correct replacement value in a query parameter", () => {
    expect(
      verify(recordedSearch, "https://shop.example/search?q=monitor", run),
    ).toEqual({ ok: true });
  });

  it("2: rejects a different value under the same parameter name", () => {
    expect(
      verify(recordedSearch, "https://shop.example/search?q=keyboard", run),
    ).toEqual({ ok: false, component: "query" });
    expect(
      verify(recordedSearch, "https://shop.example/search?q=monitor+arm", run),
    ).toEqual({ ok: false, component: "query" });
  });

  const recordedArticle = recorded("https://wiki.example/wiki/Nikola_Tesla", [
    { value: "Nikola Tesla", inputId: q },
  ]);

  it("3: accepts the correct input-dependent path", () => {
    expect(
      verify(recordedArticle, "https://wiki.example/wiki/Marie_Curie", [
        { value: "Marie Curie", inputId: q },
      ]),
    ).toEqual({ ok: true });
  });

  it("4: rejects a path that only contains the input as a substring", () => {
    const values = [{ value: "Tesla", inputId: q }];
    expect(
      verify(recordedArticle, "https://wiki.example/wiki/Tesla_coil", values),
    ).toEqual({ ok: false, component: "path" });
    expect(
      verify(recordedArticle, "https://wiki.example/w/Tesla", values),
    ).toEqual({ ok: false, component: "path" });
  });

  it("5: checks SPA fragment navigation", () => {
    const route = recorded("https://todo.example/#/active", []);
    expect(verify(route, "https://todo.example/#/active", [])).toEqual({
      ok: true,
    });
    expect(verify(route, "https://todo.example/#/completed", [])).toEqual({
      ok: false,
      component: "fragment",
    });
    const search = recorded("https://app.example/#/find?term=laptop", [
      { value: "laptop", inputId: q },
    ]);
    expect(
      verify(search, "https://app.example/#/find?term=monitor", run),
    ).toEqual({ ok: true });
    expect(
      verify(search, "https://app.example/#/find?term=keyboard", run),
    ).toEqual({ ok: false, component: "fragment" });
  });

  it("6: empty or ambiguous references cannot be established", () => {
    expect(destinationVerifiable(recordedSearch, new Map([[q, ""]]))).toBe(
      false,
    );
    expect(destinationVerifiable(recordedSearch, new Map([[q, "  "]]))).toBe(
      false,
    );
    expect(
      destinationVerifiable(
        recordedSearch,
        new Map([
          [q, "monitor"],
          [other, "Monitor"],
        ]),
      ),
    ).toBe(false);
    expect(destinationVerifiable(recordedSearch, new Map())).toBe(false);
    expect(
      destinationVerifiable(recordedSearch, new Map([[q, "monitor"]])),
    ).toBe(true);
    // Two inputs with the same run value cannot be told apart in the actual URL either.
    expect(
      verify(recordedSearch, "https://shop.example/search?q=monitor", [
        { value: "monitor", inputId: null },
      ]),
    ).toEqual({ ok: false, component: "query" });
    // A recorded [typed] part is never matched.
    const partial = recorded("https://shop.example/search?q=laptop+deals", [
      { value: "laptop", inputId: q },
    ]);
    expect(destinationVerifiable(partial, new Map([[q, "monitor"]]))).toBe(
      false,
    );
    expect(
      verify(partial, "https://shop.example/search?q=monitor+deals", run),
    ).toEqual({ ok: false, component: "unverifiable" });
  });

  it("rejects another origin", () => {
    expect(
      verify(recordedSearch, "https://evil.example/search?q=monitor", run),
    ).toEqual({ ok: false, component: "origin" });
  });
});

describe("destinationEvidence (what replay verifies)", () => {
  const typed: TypedValue[] = [{ value: "laptop", inputId: q }];
  const evidence = (raw: string, values: TypedValue[] = typed): string => {
    const form = destinationEvidence(raw, values);
    if (typeof form !== "string") throw new Error("no evidence");
    return form;
  };
  const check = (recordedRaw: string, actualRaw: string, run = typed) =>
    compareDestination(
      evidence(recordedRaw),
      destinationEvidence(actualRaw, run),
    );

  it("tells apart destinations that differ only in a fixed query value", () => {
    const completed = "https://shop.example/orders?status=completed";
    const cancelled = "https://shop.example/orders?status=cancelled";
    // The display form cannot: both blank the value.
    expect(recorded(completed, [])).toBe(recorded(cancelled, []));
    expect(check(completed, cancelled, [])).toEqual({
      ok: false,
      component: "query",
    });
    expect(check(completed, completed, [])).toEqual({ ok: true });
  });

  it("keeps fixed values, references typed ones, orders parameters by name", () => {
    expect(
      evidence("https://shop.example/search?sort=price&q=laptop&page=2"),
    ).toBe(`https://shop.example/search?page=2&q=${ref}&sort=price`);
    expect(
      check(
        "https://shop.example/search?q=laptop&sort=price",
        "https://shop.example/search?sort=price&q=monitor",
        [{ value: "monitor", inputId: q }],
      ),
    ).toEqual({ ok: true });
  });

  it("rejects a wrong replacement value, a wrong fixed value, a missing or extra parameter", () => {
    const run: TypedValue[] = [{ value: "monitor", inputId: q }];
    const base = "https://shop.example/search?q=laptop&sort=price";
    for (const actual of [
      "https://shop.example/search?q=keyboard&sort=price",
      "https://shop.example/search?q=monitor&sort=rating",
      "https://shop.example/search?q=monitor",
      "https://shop.example/search?q=monitor&sort=price&admin=1",
      "https://shop.example/search?q=monitor&sort=price&sort=rating",
    ])
      expect(check(base, actual, run)).toEqual({
        ok: false,
        component: "query",
      });
  });

  it("checks input-dependent paths exactly, never as a substring", () => {
    const run: TypedValue[] = [{ value: "monitor", inputId: q }];
    const base = "https://shop.example/item/laptop";
    expect(check(base, "https://shop.example/item/monitor", run)).toEqual({
      ok: true,
    });
    expect(
      check(base, "https://shop.example/item/monitor-stand", run),
    ).toMatchObject({ ok: false });
  });

  it("checks fragment routes and fragment parameter values", () => {
    expect(
      check(
        "https://app.example/#/list?status=open",
        "https://app.example/#/list?status=closed",
        [],
      ),
    ).toEqual({ ok: false, component: "fragment" });
    expect(
      check(
        "https://app.example/#/find/laptop",
        "https://app.example/#/find/monitor",
        [{ value: "monitor", inputId: q }],
      ),
    ).toEqual({ ok: true });
  });

  it("is null when sanitization removed something: such a destination is not verified", () => {
    for (const raw of [
      "https://shop.example/orders?status=open&session_id=abc",
      "https://user:pw@shop.example/orders",
      "https://shop.example/reset/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl",
      "https://app.example/#access_token=abc123",
    ])
      expect(destinationEvidence(raw, [])).toBeNull();
    // Nor does such an actual destination match a recorded one.
    expect(
      compareDestination(
        evidence("https://shop.example/orders?status=open", []),
        destinationEvidence(
          "https://shop.example/orders?status=open&session_id=abc",
          [],
        ),
      ),
    ).toEqual({ ok: false, component: "unverifiable" });
  });

  it("is null when too long, and page values cannot forge a reference", () => {
    expect(
      destinationEvidence(`https://shop.example/?a=${"x".repeat(80)}`, [], 60),
    ).toBeNull();
    const forged = evidence(`https://shop.example/?q=${ref}`, []);
    expect(forged).not.toContain(ref);
    expect(destinationVerifiable(forged, new Map())).toBe(true);
  });
});
