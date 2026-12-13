import { describe, expect, it } from "vitest";
import {
  containsSecret,
  findScreenshotTextSpans,
  findSecretSpans,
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

describe("screenshot text", () => {
  const covered = (text: string): string[] =>
    findScreenshotTextSpans(text).map(([start, end]) => text.slice(start, end));

  it("covers IPv4 and IPv6 addresses", () => {
    expect(covered('{\n  "origin": "203.0.113.42"\n}')).toEqual([
      "203.0.113.42",
    ]);
    expect(covered("Your IP: 198.51.100.7, port 443")).toEqual([
      "198.51.100.7",
    ]);
    expect(covered("from 10.0.0.1:8080 and 255.255.255.255.")).toEqual([
      "10.0.0.1",
      "255.255.255.255",
    ]);
    expect(covered("addr 2001:db8:85a3::8a2e:370:7334 ok")).toEqual([
      "2001:db8:85a3::8a2e:370:7334",
    ]);
    expect(
      covered("fe80::1%eth0 and 2001:0db8:0000:0000:0000:ff00:0042:8329"),
    ).toEqual(["fe80::1", "2001:0db8:0000:0000:0000:ff00:0042:8329"]);
  });

  it("leaves text that only resembles an address", () => {
    for (const text of [
      "Version 1.2.3 released",
      "Order 1.2.3.4.5 shipped",
      "256.1.1.1 is not an address",
      "Meet at 12:30:45 today",
      "std::vector and add::bed",
      "Total: 12.50 EUR",
    ])
      expect(covered(text)).toEqual([]);
  });

  it("covers credentials in authorization headers, cookies and key fields", () => {
    expect(covered("Authorization: Bearer abc123def456")).toEqual([
      "Bearer abc123def456",
    ]);
    expect(
      covered(
        '{\n  "Authorization": "Basic dXNlcjpwYXNz",\n  "Host": "httpbin.org"\n}',
      ),
    ).toEqual(["Basic dXNlcjpwYXNz"]);
    expect(covered('"Cookie": "session=abc; theme=dark"')).toEqual([
      "session=abc; theme=dark",
    ]);
    expect(covered("x-api-key: 0123456789")).toEqual(["0123456789"]);
    expect(covered("?access_token=opaque&page=2")).toEqual(["opaque&page=2"]);
    expect(covered("password = hunter2   ")).toEqual(["hunter2"]);
    expect(covered("API key: plainwords")).toEqual(["plainwords"]);
    expect(covered("Header was Token 9f8e7d6c5b")).toEqual(["9f8e7d6c5b"]);
  });

  it("keeps the field name visible and ignores names without a value", () => {
    expect(covered("Password:")).toEqual([]);
    expect(covered("Change your password: ")).toEqual([]);
    expect(covered("Basic information about cookies")).toEqual([]);
    expect(covered("passwords are case-sensitive")).toEqual([]);
  });

  it("includes every secret pattern", () => {
    const text = "key sk_live_abcdefghij1234 at 192.0.2.1";
    expect(covered(text)).toEqual(["sk_live_abcdefghij1234", "192.0.2.1"]);
    expect(findSecretSpans(text)).toHaveLength(1);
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
