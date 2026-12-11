// Serves the deterministic CDP spike fixture on loopback only.
// Used by Playwright (webServer) and for manual validation in installed Chrome.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stdout } from "node:process";
import { URL } from "node:url";

const port = 4178;
const fixtureUrl = new URL("./cdp-spike.html", import.meta.url);

createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (path !== "/" && path !== "/cdp-spike.html") {
    response.writeHead(404).end();
    return;
  }
  readFile(fixtureUrl).then(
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
