import { describe, expect, it } from "vitest";
import { containsSecret } from "./sanitize.js";
import {
  clipScreened,
  findRenderedValueSpans,
  findValueSpans,
  inputReference,
  referencedInputs,
  screenTyped,
  screenTypedUrl,
  valueForms,
} from "./typed.js";

const canary = "PrivateProjectZebra7291";
const inputA = "in_3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b";
const inputB = "in_00000002";

describe("typed value matching", () => {
  it("finds every occurrence case-insensitively", () => {
    expect(findValueSpans("Buy milk. BUY MILK!", ["buy milk"])).toEqual([
      [0, 8],
      [10, 18],
    ]);
  });

  it("matches values shorter than 3 characters only as whole tokens", () => {
    expect(findValueSpans("Qty 5, 15 items, 5x", ["5"])).toEqual([[4, 5]]);
    expect(findValueSpans("about ab", ["ab"])).toEqual([[6, 8]]);
  });

  it("matches exactly when lower-casing would shift offsets", () => {
    expect(findValueSpans("İstanbul and İzmir", ["İzmir"])).toEqual([[13, 18]]);
  });

  it("looks for the whole value and each line of a multi-line value", () => {
    expect(valueForms("  first line\nsecond  \n\n")).toEqual([
      "first line\nsecond",
      "first line",
      "second",
    ]);
    expect(valueForms("   ")).toEqual([]);
  });
});

describe("screenTyped", () => {
  it("replaces a value attributed to one input with a reference", () => {
    expect(
      screenTyped(`Delete ${canary}`, [{ value: canary, inputId: inputA }]),
    ).toEqual({ text: `Delete ${inputReference(inputA)}`, changed: true });
  });

  it("uses a placeholder when the input is unknown or overlapping values disagree", () => {
    expect(
      screenTyped("Hello Ada", [{ value: "Ada", inputId: null }]).text,
    ).toBe("Hello [typed]");
    expect(
      screenTyped("Ada Lovelace", [
        { value: "Ada Lovelace", inputId: inputA },
        { value: "Lovelace", inputId: inputB },
      ]).text,
    ).toBe("[typed]");
  });

  it("never lets page text forge a reference", () => {
    const forged = `Click {{${inputA}}}`;
    const screened = screenTyped(forged, []);
    expect(referencedInputs(screened.text)).toEqual([]);
  });

  it("produces references that are not mistaken for secrets", () => {
    expect(containsSecret(`Delete ${inputReference(inputA)}`)).toBe(false);
  });

  it("clips without cutting a reference", () => {
    const text = `${"x".repeat(190)}${inputReference(inputB)}`;
    expect(clipScreened(text, 200)).toBe("x".repeat(190));
    expect(clipScreened("short", 200)).toBe("short");
  });
});

describe("screenTypedUrl", () => {
  const typed = [{ value: "Nikola Tesla", inputId: inputB }];

  it("replaces path segments containing the value, also with _ + - for spaces", () => {
    expect(
      screenTypedUrl("https://en.wikipedia.org/wiki/Nikola_Tesla", typed),
    ).toEqual({
      url: `https://en.wikipedia.org/wiki/${inputReference(inputB)}`,
      changed: true,
    });
  });

  it("replaces query values and fragments containing the value", () => {
    const query = screenTypedUrl(
      "https://en.wikipedia.org/w/index.php?search=Nikola+Tesla&title=Special%3ASearch",
      typed,
    );
    expect(query.changed).toBe(true);
    expect(query.url).toBe(
      `https://en.wikipedia.org/w/index.php?search=${inputReference(inputB)}&title=Special%3ASearch`,
    );
    expect(
      screenTypedUrl("https://app.example/#/search/nikola-tesla", typed).url,
    ).toBe(`https://app.example/#${inputReference(inputB)}`);
  });

  it("leaves URLs without typed values byte-identical", () => {
    const url = "https://example.com/a%20b?q=&x=1#top";
    expect(screenTypedUrl(url, typed)).toEqual({ url, changed: false });
  });

  it("matches short values only as whole tokens of a part", () => {
    expect(
      screenTypedUrl("https://shop.example/item/5?size=15", [
        { value: "5", inputId: null },
      ]).url,
    ).toBe("https://shop.example/item/[typed]?size=15");
  });
});

describe("findRenderedValueSpans (screenshot redaction over joined text nodes)", () => {
  it("finds a value split across adjacent nodes, whatever the case", () => {
    // "Hello, " + "Zeb" + "EDI" + "ah!" joined in document order.
    expect(findRenderedValueSpans("Hello, ZebEDIah!", ["Zebediah"])).toEqual([
      [7, 15],
    ]);
  });

  it("lets whitespace between words differ or be missing", () => {
    const text = "Grace\n    Hopper / GraceHopper / grace   hopper";
    expect(findRenderedValueSpans(text, ["Grace Hopper"])).toEqual([
      [0, 16],
      [19, 30],
      [33, 47],
    ]);
  });

  it("matches short values only as whole tokens", () => {
    expect(findRenderedValueSpans("ab cab ab", ["ab"])).toEqual([
      [0, 2],
      [7, 9],
    ]);
  });

  it("treats values as text, never as a pattern", () => {
    expect(
      findRenderedValueSpans("a.c abc (x)+ [y]", ["a.c", "(x)+", "[y]"]),
    ).toEqual([
      [0, 3],
      [8, 12],
      [13, 16],
    ]);
    expect(findRenderedValueSpans("abc", ["a.c"])).toEqual([]);
    expect(findRenderedValueSpans("a/b-c\\d", ["a/b-c\\d"])).toEqual([[0, 7]]);
  });

  it("ignores empty forms", () => {
    expect(findRenderedValueSpans("text", ["", "   "])).toEqual([]);
  });
});
