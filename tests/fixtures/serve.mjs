// Serves the deterministic test fixtures on loopback only.
// Used by Playwright (webServer) and for manual validation in installed Chrome.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stdout } from "node:process";
import { URL } from "node:url";

const port = 4178;
const fixtures = new Map([
  ["/", "cdp-spike.html"],
  ["/cdp-spike.html", "cdp-spike.html"],
  ["/recording.html", "recording.html"],
  ["/recording-next.html", "recording-next.html"],
  ["/todo.html", "todo.html"],
]);

createServer((request, response) => {
  const requested = new URL(request.url ?? "/", "http://127.0.0.1");
  const path = requested.pathname;
  // Server-side redirect, as a wiki does: ?article=<value> -> /article/<value>.
  const article = requested.searchParams.get("article");
  if (path === "/recording-next.html" && article !== null) {
    response
      .writeHead(302, {
        location: `/article/${encodeURIComponent(article.trim().replaceAll(" ", "_"))}`,
      })
      .end();
    return;
  }
  // /article/<anything>: a page whose path holds a typed value (redirect target of the wiki form).
  const file = path.startsWith("/article/")
    ? "recording-next.html"
    : fixtures.get(path);
  if (file === undefined) {
    response.writeHead(404).end();
    return;
  }
  readFile(new URL(`./${file}`, import.meta.url)).then(
    (body) => {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(body);
    },
    () => {
      response.writeHead(500).end();
    },
  );
}).listen(port, "127.0.0.1", () => {
  stdout.write(`Fixture: http://127.0.0.1:${String(port)}/cdp-spike.html\n`);
});
