process.env["NODE_ENV"] = "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapConnections, mapBroadcastLine, GatewayPoller, unknownSnapshot } from "../src/indicators.js";
import { ScreenHub } from "../src/screen.js";
import { EventEmitter } from "node:events";

const connections = {
  service: "pigateway",
  at: "2026-12-24T20:40:00.000Z",
  items: [
    { id: "atem", label: "ATEM", state: "off", configured: true, lastSeenAt: null },
    { id: "encoder", label: "Encoder", state: "connected", configured: true, lastSeenAt: null },
    { id: "soundweb", label: "Sound system", state: "off", configured: null, lastSeenAt: null },
    { id: "cam1", label: "Camera 1", state: "connected", configured: true, lastSeenAt: null },
    { id: "cam2", label: "Camera 2", state: "off", configured: true, lastSeenAt: null },
    { id: "pivoice", label: "Voice", state: "connected", configured: null, lastSeenAt: null },
    { id: "auditor", label: "Auditor", state: "connected", configured: true, lastSeenAt: null },
    { id: "youtube", label: "YouTube", state: "connected", configured: null, lastSeenAt: null }
  ]
};

const byId = (snap: ReturnType<typeof mapConnections>) => Object.fromEntries(snap.indicators.map((i) => [i.id, i.state]));

test("mapConnections: AV rack off is grey, cameras and captions off are problems", () => {
  const states = byId(mapConnections(connections, 1));
  assert.equal(states["atem"], "off");
  assert.equal(states["encoder"], "ok");
  assert.equal(states["soundweb"], "off");
  assert.equal(states["cam1"], "ok");
  assert.equal(states["cam2"], "problem");
  assert.equal(states["captions"], "ok");
  assert.equal(states["youtube"], "ok");
});

test("mapConnections: missing or unknown items read as unknown, never as ok", () => {
  const states = byId(mapConnections({ items: [{ id: "atem", state: "maybe" }] }, 1));
  assert.equal(states["atem"], "unknown");
  assert.equal(states["cam1"], "unknown");
  assert.equal(states["captions"], "unknown");
  assert.equal(mapConnections({}, 1).gateway, "ok");
});

test("poller: a failed or slow gateway gives an unknown snapshot, never the last known values", async () => {
  const seen: string[] = [];
  let mode: "ok" | "down" = "ok";
  const fetchImpl = (async (url: string, init: RequestInit) => {
    assert.match(url, /\/api\/v1\/connections$/);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer view-key");
    if (mode === "down") throw new Error("connect ECONNREFUSED");
    return new Response(JSON.stringify(connections), { status: 200 });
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
  hub.setIndicators(mapConnections(connections, 2));
  hub.attach(reply, 0);
  assert.match(frames[0]!, /^event: indicators/);
  hub.setIndicators(unknownSnapshot(3));
  assert.match(frames.at(-1)!, /"gateway":"unknown"/);
});

const conn = (captions: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  items: [
    { id: "pivoice", state: captions["pivoice"] ?? "connected" },
    { id: "auditor", state: captions["auditor"] ?? "connected" },
    { id: "cam1", state: "connected" },
    { id: "cam2", state: "connected" },
    { id: "youtube", state: "connected" }
  ],
  ...extra
});
const captionsOf = (body: unknown) => mapConnections(body, 1).indicators.find((i) => i.id === "captions")!.state;

test("captions: closed on purpose with no speech is waiting (grey, not a problem)", () => {
  assert.equal(captionsOf(conn({ auditor: "waiting" })), "waiting");
});

test("captions: idle to speech: the stream connected is ok", () => {
  assert.equal(captionsOf(conn({ auditor: "connected" })), "ok");
});

test("captions: a stream failing or pivoice down is a problem, even next to waiting", () => {
  assert.equal(captionsOf(conn({ auditor: "off" })), "problem");
  assert.equal(captionsOf(conn({ pivoice: "off", auditor: "waiting" })), "problem");
});

test("captions: an unrecognised auditor state reads as unknown, not ok", () => {
  assert.equal(captionsOf(conn({ auditor: "sideways" })), "unknown");
});

test("broadcast line: the readiness from pigateway passes through with its text", () => {
  const snapshot = mapConnections(
    conn({}, { broadcast: { state: "not_ready", id: "b1", title: "Jouluyön messu", startsAt: "2026-12-24T20:00:00.000Z", missing: ["no stream bound yet"], encoder: "not_sending" } }),
    1
  );
  assert.equal(snapshot.broadcast?.state, "not_ready");
  assert.equal(snapshot.broadcast?.title, "Jouluyön messu");
  assert.deepEqual(snapshot.broadcast?.missing, ["no stream bound yet"]);
});

test("broadcast line: missing, odd or too-long values never break the line", () => {
  assert.equal(mapBroadcastLine(undefined).state, "unknown");
  assert.equal(mapBroadcastLine({ state: "dancing" }).state, "unknown");
  const line = mapBroadcastLine({ state: "ready", title: "t".repeat(400), encoder: "on fire", missing: [1, "x"] });
  assert.equal(line.title?.length, 200);
  assert.equal(line.encoder, "unknown");
  assert.deepEqual(line.missing, ["x"]);
});

test("broadcast line: unknown when pigateway has none, and in the unknown snapshot", () => {
  assert.equal(mapConnections({ items: [] }, 1).broadcast?.state, "unknown");
  assert.equal(unknownSnapshot(1).broadcast?.state, "unknown");
});
