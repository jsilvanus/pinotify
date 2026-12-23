process.env["NODE_ENV"] = "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { decide, readAccessKeys, readEnforceMode, routeLevel, levelFromAuthorization } from "../src/access.js";

const KEYS = {
  PINOTIFY_KEY_VIEW: "key-view",
  PINOTIFY_KEY_CONTENT_CREATION: "key-content",
  PINOTIFY_KEY_OPERATE: "key-operate",
  PINOTIFY_KEY_SETUP: "key-setup",
  PINOTIFY_KEY_ADMIN: "key-admin",
};

function appFor(mode: "off" | "log" | "on") {
  const config = loadConfig({
    PINOTIFY_COOLDOWN_MS: "0",
    PINOTIFY_ADMIN_TOKEN: "legacy-admin",
    PINOTIFY_SEND_TOKEN: "legacy-send",
    PINOTIFY_ACCESS_ENFORCE: mode,
    ...KEYS,
  });
  return buildApp(config).app;
}

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

test("access: flag, keys, classes", () => {
  assert.equal(readEnforceMode({}, "PINOTIFY"), "off");
  assert.equal(readEnforceMode({ PINOTIFY_ACCESS_ENFORCE: "on" }, "PINOTIFY"), "on");
  const keys = readAccessKeys(KEYS, "PINOTIFY");
  assert.equal(levelFromAuthorization("Bearer key-setup", keys), "setup");
  assert.equal(routeLevel("POST", "/api/v1/notify"), "operate");
  assert.equal(routeLevel("GET", "/api/v1/contacts"), "admin");
  assert.equal(routeLevel("GET", "/api/v1/log"), "view");
  assert.equal(routeLevel("PUT", "/api/v1/provider"), "setup");
  assert.equal(routeLevel("PATCH", "/api/v1/unlisted"), "admin");
  assert.equal(decide("GET", "/api/v1/log", undefined, keys).status, 401);
  assert.equal(decide("GET", "/api/v1/log", "Bearer key-view", keys).status, 200);
  assert.equal(decide("POST", "/api/v1/notify", "Bearer key-view", keys).status, 403);
});

test("access off: legacy tokens behave as before", async (t) => {
  const app = appFor("off");
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/api/v1/contacts" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/v1/contacts", headers: { authorization: "Bearer legacy-send" } })).statusCode, 403);
  assert.equal((await app.inject({ url: "/api/v1/contacts", headers: { authorization: "Bearer legacy-admin" } })).statusCode, 200);
});

test("access log: refused requests are still served", async (t) => {
  const app = appFor("log");
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/api/v1/contacts", headers: auth("key-view") })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/contacts" })).statusCode, 200);
});

test("access on: levels enforced, legacy tokens ignored, health open", async (t) => {
  const app = appFor("on");
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/health" })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/contacts" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/v1/contacts", headers: { authorization: "Bearer legacy-admin" } })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/v1/contacts", headers: auth("key-setup") })).statusCode, 403);
  assert.equal((await app.inject({ url: "/api/v1/contacts", headers: auth("key-admin") })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/log", headers: auth("key-view") })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/provider", headers: auth("key-content") })).statusCode, 200);
  assert.equal((await app.inject({ method: "PUT", url: "/api/v1/provider", headers: auth("key-operate"), payload: {} })).statusCode, 403);
});
