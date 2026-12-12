import { describe, expect, it } from "vitest";
import {
  containsSecret,
  isSensitiveParameterName,
  sanitizeUrl,
  screenText,
} from "./sanitize.js";

// Fake, non-functional values shaped like real secrets.
const fakeSecrets = [
  "sk_live_FAKEfake1234567890abcd",
  "sk-FAKEfake1234567890abcdEF",
  "ghp_FAKEfake1234567890abcdEFGH",
  "xoxb-1234567890-FAKEfake",
  "AKIAFAKEFAKEFAKEFAKE",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.ZmFrZXNpZ25hdHVyZQ",
  "-----BEGIN RSA PRIVATE KEY-----",
  "4111 1111 1111 1111",
  "4111-1111-1111-1111",
  "Zq7Xp2Lm9Kd4Rt8Wv3Nb6Hy1Gf5Js0Qe",
];

describe("secret screening", () => {
  it.each(fakeSecrets)("detects %s", (secret) => {
    expect(containsSecret(`value: ${secret} end`)).toBe(true);
    expect(screenText(`value: ${secret} end`)).toBe("value: [redacted] end");
  });

  it.each([
    "Customer name",
    "Order #12345 shipped on 2026-12-11",
    "Add to cart",
    "https://example.com/products/blue-shirt-large",
    "4111 1111 1111 1112", // fails Luhn
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", // low entropy
    "internationalization-and-localization", // no digits
    "[redacted]",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(containsSecret(text)).toBe(false);
  });

  it("normalizes whitespace and truncates without leaving half a marker", () => {
    expect(screenText("  a \n b  ")).toBe("a b");
    expect(screenText("x".repeat(300), 10)).toBe(`${"x".repeat(9)}…`);
    const truncated = screenText(
      `${"x".repeat(5)} ${fakeSecrets[0] ?? ""}`,
      10,
    );
    expect(truncated).toBe("xxxxx …");
    expect(containsSecret(truncated)).toBe(false);
  });
});

describe("parameter names", () => {
  it.each([
    "password",
    "access_token",
    "sessionId",
    "api_key",
    "apikey",
    "code",
    "state",
    "X-Amz-Signature",
    "otp",
    "auth",
  ])("treats %s as sensitive", (name) => {
    expect(isSensitiveParameterName(name)).toBe(true);
  });

  it.each(["q", "search", "page", "keyword", "author", "lang", "sort"])(
    "keeps %s",
    (name) => {
      expect(isSensitiveParameterName(name)).toBe(false);
    },
  );
});

describe("sanitizeUrl", () => {
  it("keeps an untouched URL executable; display drops parameter values", () => {
    const raw = "https://example.com/search?q=blue+shirt&flag#/results";
    expect(sanitizeUrl(raw)).toEqual({
      display: "https://example.com/search?q=&flag=#/results",
      executable: raw,
    });
    const plain = "https://example.com/a/b";
    expect(sanitizeUrl(plain)).toEqual({ display: plain, executable: plain });
  });

  it("never puts a typed value into the display form", () => {
    const result = sanitizeUrl(
      "https://example.com/post?custname=Ada+Lovelace",
    );
    expect(result?.display).toBe("https://example.com/post?custname=");
    expect(result?.display).not.toContain("Ada");
  });

  it("removes credentials, sensitive and secret-like parameters; not executable", () => {
    const result = sanitizeUrl(
      "https://user:pw@example.com/cb?code=abc&q=x&ref=sk_live_FAKEfake1234567890abcd",
    );
    expect(result).toEqual({
      display: "https://example.com/cb?q=",
      executable: null,
    });
  });

  it("screens fragment parameters but keeps a fragment route", () => {
    expect(
      sanitizeUrl("https://app.example/#access_token=abc&token_type=bearer"),
    ).toEqual({ display: "https://app.example/", executable: null });
    expect(sanitizeUrl("https://app.example/#/cb?state=s&tab=2")).toEqual({
      display: "https://app.example/#/cb?tab=",
      executable: null,
    });
    const route = "https://app.example/#/inbox";
    expect(sanitizeUrl(route)).toEqual({ display: route, executable: route });
  });

  it("drops a secret in the path", () => {
    expect(
      sanitizeUrl("https://example.com/reset/Zq7Xp2Lm9Kd4Rt8Wv3Nb6Hy1Gf5Js0Qe"),
    ).toEqual({ display: "https://example.com/", executable: null });
  });

  it("rejects non-http URLs and garbage", () => {
    expect(sanitizeUrl("chrome://settings")).toBeUndefined();
    expect(sanitizeUrl("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeUrl("not a url")).toBeUndefined();
  });
});
