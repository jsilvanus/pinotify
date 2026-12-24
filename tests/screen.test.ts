process.env["NODE_ENV"] = "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { routeLevel } from "../src/access.js";

const ADMIN = { authorization: "Bearer admin-token" };
const SEND = { authorization: "Bearer send-token" };

function config(extra: Record<string, string> = {}) {
  return loadConfig({
    PINOTIFY_ADMIN_TOKEN: "admin-token",
    PINOTIFY_SEND_TOKEN: "send-token",
    ...extra
  });
}

const good = {
  severity: "serious",
  source: "picam",
  key: "picam:cam1-frozen",
  title: "Camera 1 frozen",
  text: "Camera 1 has stopped sending pictures. It is being restarted."
};

test("screen: posting needs a send or admin token, reading works with either", async () => {
  const { app } = buildApp(config());
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/screen/alerts", payload: good })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: SEND, payload: good })).statusCode, 202);
  const list = await app.inject({ url: "/api/v1/screen/alerts", headers: SEND });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().length, 1);
  assert.equal((await app.inject({ url: "/api/v1/screen/alerts", headers: ADMIN })).statusCode, 200);
  await app.close();
});

test("screen: a box confirms receipt; unknown ids are 404", async () => {
  const { app } = buildApp(config());
  const made = (await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: SEND, payload: good })).json();
  const ok = await app.inject({ method: "POST", url: `/api/v1/screen/alerts/${made.id}/received`, headers: SEND });
  assert.equal(ok.statusCode, 204);
  const list = (await app.inject({ url: "/api/v1/screen/alerts", headers: SEND })).json();
  assert.equal(list[0].received.count, 1);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/screen/alerts/9999/received", headers: SEND })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: `/api/v1/screen/alerts/${made.id}/received` })).statusCode, 401);
  await app.close();
});

test("screen: invalid alerts are refused with a plain message", async () => {
  const { app } = buildApp(config());
  const cases: Array<Record<string, unknown>> = [
    { ...good, severity: "loud" },
    { ...good, source: "Bad Source!" },
    { ...good, title: "" },
    { ...good, title: "x".repeat(81) },
    { ...good, text: "x".repeat(301) },
    { ...good, key: "Has Spaces" }
  ];
  for (const payload of cases) {
    const res = await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: SEND, payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80));
  }
  await app.close();
});

test("screen: the key defaults to source and title, and the buffer keeps the newest", async () => {
  const { app } = buildApp(config());
  const first = await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: SEND, payload: { severity: "info", source: "pitimer", title: "Timer started" } });
  assert.equal(first.json().key, "pitimer:timer-started");
  for (let i = 0; i < 205; i++) {
    await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: SEND, payload: { severity: "info", source: "pitest", title: `n${i}` } });
  }
  const recent = (await app.inject({ url: "/api/v1/screen/alerts?limit=200", headers: SEND })).json();
  assert.equal(recent.length, 200);
  assert.equal(recent.at(-1).title, "n204");
  await app.close();
});

test("screen: access levels in enforce mode give the box a view key and refuse posting", async () => {
  const keys = {
    PINOTIFY_ACCESS_ENFORCE: "on",
    PINOTIFY_KEY_VIEW: "view-key",
    PINOTIFY_KEY_OPERATE: "operate-key"
  };
  const { app } = buildApp(config(keys));
  const view = { authorization: "Bearer view-key" };
  const operate = { authorization: "Bearer operate-key" };
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/screen/alerts", payload: good })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: view, payload: good })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: operate, payload: good })).statusCode, 202);
  assert.equal((await app.inject({ url: "/api/v1/screen/alerts", headers: view })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/screen/alerts/stream" })).statusCode, 401);
  await app.close();
  assert.equal(routeLevel("POST", "/api/v1/screen/alerts"), "operate");
  assert.equal(routeLevel("GET", "/api/v1/screen/alerts/stream"), "view");
});

test("screen: the stream replays the backlog after Last-Event-ID and pushes new alerts live", async () => {
  const { app } = buildApp(config());
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const post = (title: string) =>
    new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ severity: "info", source: "pitest", title });
      const req = request(
        { host: "127.0.0.1", port, path: "/api/v1/screen/alerts", method: "POST", headers: { ...SEND, "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        }
      );
      req.on("error", reject);
      req.end(body);
    });

  await post("first");
  await post("second");

  const received: string[] = [];
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/screen/alerts/stream`, {
    headers: { ...SEND, "last-event-id": "1" },
    signal: ac.signal
  });
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get("content-type")), /text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  // A live alert published after the client connected.
  await post("third");
  let buffer = "";
  while (received.length < 2) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const data = /data: (.*)/.exec(block);
      if (data) received.push(JSON.parse(data[1]!).title);
    }
  }
  ac.abort();
  assert.deepEqual(received, ["second", "third"]);
  await app.close();
});
