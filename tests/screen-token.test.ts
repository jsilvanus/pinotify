process.env["NODE_ENV"] = "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp, isScreenViewRoute } from "../src/app.js";
import { configProblems, loadConfig } from "../src/config.js";

const ADMIN = { authorization: "Bearer admin-token" };
const SEND = { authorization: "Bearer send-token" };
const SCREEN = { authorization: "Bearer screen-token" };
const good = { severity: "info", source: "pitest", title: "Hello" };

function config(extra: Record<string, string> = {}) {
  return loadConfig({
    PINOTIFY_ADMIN_TOKEN: "admin-token",
    PINOTIFY_SEND_TOKEN: "send-token",
    PINOTIFY_SCREEN_TOKEN: "screen-token",
    PINOTIFY_COOLDOWN_MS: "0",
    ...extra
  });
}

test("screen token: config refuses a screen token equal to the admin or send token", () => {
  assert.deepEqual(configProblems(config()), []);
  assert.equal(configProblems(config({ PINOTIFY_SCREEN_TOKEN: "admin-token" })).length, 1);
  assert.equal(configProblems(config({ PINOTIFY_SCREEN_TOKEN: "send-token" })).length, 1);
});

test("screen token: the screen view routes accept it, with access levels off", async () => {
  const { app } = buildApp(config());
  assert.equal((await app.inject({ url: "/api/v1/screen/alerts", headers: SCREEN })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/screen/indicators", headers: SCREEN })).statusCode, 404);
  const made = (await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: SEND, payload: good })).json();
  assert.equal((await app.inject({ method: "POST", url: `/api/v1/screen/alerts/${made.id}/received`, headers: SCREEN })).statusCode, 204);
  await app.close();
});

test("screen token: refused on every other route, including publishing and the admin area", async () => {
  const { app } = buildApp(config());
  for (const [method, url] of [
    ["POST", "/api/v1/screen/alerts"],
    ["GET", "/api/v1/contacts"],
    ["GET", "/api/v1/log"],
    ["GET", "/api/v1/outbox"],
    ["POST", "/api/v1/notify"],
    ["GET", "/api/v1/provider"]
  ] as const) {
    const res = await app.inject({ method, url, headers: SCREEN, payload: method === "POST" ? good : undefined });
    assert.equal(res.statusCode, 403, `${method} ${url}`);
  }
  await app.close();
});

test("screen token: with access levels on, the screen routes still accept it and nothing else does", async () => {
  const { app } = buildApp(config({ PINOTIFY_ACCESS_ENFORCE: "on", PINOTIFY_KEY_VIEW: "view-key", PINOTIFY_KEY_OPERATE: "operate-key" }));
  assert.equal((await app.inject({ url: "/api/v1/screen/alerts", headers: SCREEN })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/screen/alerts", headers: SCREEN, payload: good })).statusCode, 403);
  assert.equal((await app.inject({ url: "/api/v1/contacts", headers: SCREEN })).statusCode, 403);
  // Unknown tokens are still refused.
  assert.equal((await app.inject({ url: "/api/v1/screen/alerts", headers: { authorization: "Bearer nope" } })).statusCode, 401);
  // The view key still works as before.
  assert.equal((await app.inject({ url: "/api/v1/screen/alerts", headers: { authorization: "Bearer view-key" } })).statusCode, 200);
  await app.close();
});

test("screen token: the stream opens with it (headers arrive), and a bad token is still refused", async () => {
  const { app } = buildApp(config());
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as { port: number }).port;
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/screen/alerts/stream`, { headers: { authorization: "Bearer screen-token" }, signal: ac.signal });
  assert.equal(res.status, 200);
  ac.abort();
  const bad = await fetch(`http://127.0.0.1:${port}/api/v1/screen/alerts/stream`, { headers: { authorization: "Bearer nope" } });
  assert.equal(bad.status, 401);
  await app.close();
});

test("screen token: the route rule is exact", () => {
  assert.equal(isScreenViewRoute("GET", "/api/v1/screen/alerts"), true);
  assert.equal(isScreenViewRoute("POST", "/api/v1/screen/alerts/12/received"), true);
  assert.equal(isScreenViewRoute("POST", "/api/v1/screen/alerts"), false);
  assert.equal(isScreenViewRoute("GET", "/api/v1/screen/alerts/12/received"), false);
  assert.equal(isScreenViewRoute("GET", "/api/v1/contacts"), false);
});
