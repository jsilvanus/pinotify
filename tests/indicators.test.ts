process.env["NODE_ENV"] = "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapStatus, GatewayPoller, unknownSnapshot } from "../src/indicators.js";
import { ScreenHub } from "../src/screen.js";
import { EventEmitter } from "node:events";

const status = {
  atem: { configured: true, connected: false },
  encoder: { configured: true, connected: true },
  pisound: { connected: false },
  pivoice: { connected: true },
  transcripts: { source: { configured: true, connected: true } },
  youtube: { state: "live" },
  cameras: [
    { id: "cam1", connection: "connected" },
    { id: "cam2", connection: "frozen" }
  ]
};

const byId = (snap: ReturnType<typeof mapStatus>) => Object.fromEntries(snap.indicators.map((i) => [i.id, i.state]));

test("mapStatus: the AV rack shows off (not a problem) when unreachable; cameras and captions map", () => {
  const states = byId(mapStatus(status, 1));
  assert.equal(states["atem"], "off");
  assert.equal(states["encoder"], "ok");
  assert.equal(states["soundweb"], "off");
  assert.equal(states["cam1"], "ok");
  assert.equal(states["cam2"], "problem");
  assert.equal(states["captions"], "ok");
  assert.equal(states["youtube"], "ok");
});

test("mapStatus: fields missing from the gateway read as unknown, never as ok", () => {
  const states = byId(mapStatus({}, 1));
  assert.equal(states["atem"], "unknown");
  assert.equal(states["cam1"], "unknown");
  assert.equal(states["captions"], "unknown");
  assert.equal(states["youtube"], "unknown");
  assert.equal(mapStatus({}, 1).gateway, "ok");
});

test("poller: a failed or slow gateway gives an unknown snapshot, never the last known values", async () => {
  const seen: string[] = [];
  let mode: "ok" | "down" = "ok";
  const fetchImpl = (async (url: string, init: RequestInit) => {
    assert.match(url, /\/api\/v1\/status$/);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer view-key");
    if (mode === "down") throw new Error("connect ECONNREFUSED");
    return new Response(JSON.stringify(status), { status: 200 });
  }) as typeof fetch;
  const poller = new GatewayPoller({
    baseUrl: "http://gateway.example.invalid:3000/",
    viewKey: "view-key",
    intervalMs: 60_000,
    fetchImpl,
    onSnapshot: (snap) => seen.push(`${snap.gateway}:${snap.indicators[0]!.state}`)
  });
  await poller.pollOnce();
  mode = "down";
  const down = await poller.pollOnce();
  assert.deepEqual(seen, ["ok:off", "unknown:unknown"]);
  assert.equal(down.gateway, "unknown");
  assert.ok(down.indicators.every((i) => i.state === "unknown"));
});

test("poller: a non-OK answer is also unknown", async () => {
  const poller = new GatewayPoller({
    baseUrl: "http://gateway.example.invalid:3000",
    intervalMs: 60_000,
    fetchImpl: (async () => new Response("no", { status: 401 })) as typeof fetch,
    onSnapshot: () => {}
  });
  assert.equal((await poller.pollOnce()).gateway, "unknown");
  assert.equal(unknownSnapshot(5).indicators.length, 7);
});

test("screen hub: indicator snapshots reach an open stream and are sent first on connect", () => {
  const hub = new ScreenHub();
  const frames: string[] = [];
  const reply = {
    raw: Object.assign(new EventEmitter(), {
      writeHead() {},
      write: (f: string) => frames.push(f),
      flushHeaders() {}
    }),
    hijack() {}
  } as unknown as Parameters<ScreenHub["attach"]>[0];
  hub.setIndicators(mapStatus(status, 2));
  hub.attach(reply, 0);
  assert.match(frames[0]!, /^event: indicators/);
  hub.setIndicators(unknownSnapshot(3));
  assert.match(frames.at(-1)!, /"gateway":"unknown"/);
});
