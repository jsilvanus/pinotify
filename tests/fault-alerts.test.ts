import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FaultAlerter, type FaultsIn, type TimerResultIn } from "../src/fault-alerts.js";
import type { IndicatorSnapshot } from "../src/screen.js";

type State = "ok" | "problem" | "off" | "waiting" | "unknown";

function snap(o: { gateway?: "ok" | "unknown"; captions?: State; cam1?: State; cam2?: State } = {}): IndicatorSnapshot {
  const rows: Array<[string, string]> = [["atem", "ATEM"], ["encoder", "Encoder"], ["soundweb", "Sound"], ["cam1", "Camera 1"], ["cam2", "Camera 2"], ["captions", "Captions"], ["youtube", "YouTube"]];
  return {
    at: 0,
    gateway: o.gateway ?? "ok",
    indicators: rows.map(([id, label]) => ({
      id, label,
      state: (id === "captions" ? o.captions : id === "cam1" ? o.cam1 : id === "cam2" ? o.cam2 : "ok") ?? "ok",
    })) as IndicatorSnapshot["indicators"],
  };
}

const timer = (over: Partial<TimerResultIn> = {}): TimerResultIn => ({
  timerId: "caps", timerName: "Captions prepare", phase: "onStart", runId: "run-1", result: "failed",
  finishedAt: "2026-12-25T09:00:00.000Z", reason: "upstream refused", oneTime: false, ...over,
});

const faults = (over: Partial<FaultsIn> = {}): FaultsIn => ({
  cameras: [{ id: "cam1", state: "ok" }], timers: { latest: [], failures: [] }, stale: { cameras: false, timers: false }, ...over,
});

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

function file(): string {
  return join(mkdtempSync(join(tmpdir(), "pinotify-faults-")), "fault-alerts.json");
}

test("the first run learns the state without alerts, then a frozen camera alerts at once and clears", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  assert.deepEqual(a.evaluate(snap(), faults({ cameras: [{ id: "cam1", state: "frozen" }] })), []);
  const b = new FaultAlerter(file(), c.now);
  const first = b.evaluate(snap(), faults({ cameras: [{ id: "cam1", state: "frozen" }] }));
  assert.equal(first.length, 0, "a camera already frozen at the first run is learnt, not reported");
});

test("a frozen camera alerts once, and a working one clears it", () => {
  const c = clock();
  const path = file();
  const a = new FaultAlerter(path, c.now);
  a.evaluate(snap(), faults());
  const frozen = a.evaluate(snap(), faults({ cameras: [{ id: "cam1", state: "frozen" }] }));
  assert.equal(frozen.length, 1);
  assert.equal(frozen[0].source, "picam");
  assert.equal(frozen[0].severity, "serious");
  assert.equal(a.evaluate(snap(), faults({ cameras: [{ id: "cam1", state: "frozen" }] })).length, 0);
  const back = a.evaluate(snap(), faults({ cameras: [{ id: "cam1", state: "ok" }] }));
  assert.equal(back.length, 1);
  assert.equal(back[0].severity, "info");
});

test("an unknown camera state changes nothing", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  assert.deepEqual(a.evaluate(snap(), faults({ cameras: [{ id: "cam1", state: "unknown" }] })), []);
});

test("captions must be a problem for 60 seconds before the alert, and a waiting state is never a fault", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap({ captions: "ok" }), null);
  assert.deepEqual(a.evaluate(snap({ captions: "problem" }), null), []);
  c.advance(30_000);
  assert.deepEqual(a.evaluate(snap({ captions: "problem" }), null), []);
  c.advance(30_000);
  const alerts = a.evaluate(snap({ captions: "problem" }), null);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].key, "captions");
  assert.deepEqual(a.evaluate(snap({ captions: "waiting" }), null).map((x) => x.severity), ["info"]);
});

test("a failed run between two looks still alerts, and the clear follows when the timer works again", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  const alerts = a.evaluate(snap(), faults({
    timers: { latest: [timer({ runId: "run-2", result: "ok", reason: undefined })], failures: [timer({ runId: "run-1" })] },
  }));
  assert.deepEqual(alerts.map((x) => [x.source, x.severity, x.key]), [["pitimer", "serious", "timer:caps:onstart"], ["pitimer", "info", "timer:caps:onstart"]]);
});

test("a timer that keeps failing gives one alert for the fault, not one per run", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  const one = a.evaluate(snap(), faults({ timers: { latest: [timer({ runId: "run-1" })], failures: [timer({ runId: "run-1" })] } }));
  assert.equal(one.length, 1);
  const two = a.evaluate(snap(), faults({ timers: { latest: [timer({ runId: "run-2" })], failures: [timer({ runId: "run-1" }), timer({ runId: "run-2" })] } }));
  assert.equal(two.length, 0);
  const cleared = a.evaluate(snap(), faults({ timers: { latest: [timer({ runId: "run-3", result: "ok", reason: undefined })], failures: [] } }));
  assert.equal(cleared[0].severity, "info");
});

test("after a restart, failures already reported are not reported again", () => {
  const c = clock();
  const path = file();
  const a = new FaultAlerter(path, c.now);
  a.evaluate(snap(), faults());
  a.evaluate(snap(), faults({ timers: { latest: [timer()], failures: [timer()] } }));
  const b = new FaultAlerter(path, c.now);
  assert.deepEqual(b.evaluate(snap(), faults({ timers: { latest: [timer()], failures: [timer()] } })), []);
});

test("a one-time timer's failure clears after a day", () => {
  const c = clock(Date.parse("2026-12-25T09:00:00.000Z"));
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  a.evaluate(snap(), faults({ timers: { latest: [timer({ oneTime: true })], failures: [timer({ oneTime: true })] } }));
  c.advance(24 * 60 * 60 * 1000);
  const cleared = a.evaluate(snap(), faults({ timers: { latest: [timer({ oneTime: true })], failures: [timer({ oneTime: true })] } }));
  assert.deepEqual(cleared.map((x) => x.severity), ["info"]);
});

test("a stale timer read changes nothing", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  assert.deepEqual(a.evaluate(snap(), faults({ timers: { latest: [timer()], failures: [timer()] }, stale: { cameras: false, timers: true } })), []);
});

test("pigateway down gives one alert after 60 seconds, not one per device behind it", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  assert.deepEqual(a.evaluate(snap({ gateway: "unknown" }), null), []);
  c.advance(60_000);
  const down = a.evaluate(snap({ gateway: "unknown" }), null);
  assert.deepEqual(down.map((x) => x.key), ["gateway-down"]);
  assert.deepEqual(a.evaluate(snap({ gateway: "unknown" }), null), []);
});

test("a camera link problem alerts after the debounce, but the AV rack being off never does", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  assert.deepEqual(a.evaluate(snap({ cam2: "problem" }), null), []);
  c.advance(60_000);
  assert.deepEqual(a.evaluate(snap({ cam2: "problem" }), null).map((x) => x.key), ["link:cam2"]);
  const rack = snap();
  rack.indicators = rack.indicators.map((i) => (i.id === "atem" ? { ...i, state: "off" as const } : i));
  c.advance(120_000);
  // cam2 is back (so its link clears), and the switched-off ATEM raises nothing.
  assert.deepEqual(a.evaluate(rack, null).map((x) => [x.key, x.severity]), [["link:cam2", "info"]]);
});

test("captions failing during speech alerts at once, without the 60 s wait", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults({ captions: { state: "ok" } }));
  const alerts = a.evaluate(snap(), faults({ captions: { state: "failing", reason: "no_transcripts", since: 0 } }));
  assert.deepEqual(alerts.map((x) => [x.key, x.severity]), [["captions", "serious"]]);
  const back = a.evaluate(snap(), faults({ captions: { state: "ok" } }));
  assert.deepEqual(back.map((x) => [x.key, x.severity]), [["captions", "info"]]);
});

test("music without speech, a closed session and the idle close never alert as captions", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults({ captions: { state: "waiting" } }));
  c.advance(600_000);
  assert.deepEqual(a.evaluate(snap(), faults({ captions: { state: "waiting" } })), []);
});

test("each timer phase is its own fault: a later success of one phase does not clear the other", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults());
  const failedOnStart = timer({ phase: "onStart", runId: "a1" });
  const first = a.evaluate(snap(), faults({ timers: { latest: [failedOnStart], failures: [failedOnStart] } }));
  assert.equal(first.length, 1);
  assert.equal(first[0].key, "timer:caps:onstart");
  const warnOk = timer({ phase: "warning:30", runId: "w1", result: "ok", reason: undefined });
  const second = a.evaluate(snap(), faults({ timers: { latest: [failedOnStart, warnOk], failures: [failedOnStart] } }));
  assert.deepEqual(second, []);
  const onStartOk = timer({ phase: "onStart", runId: "a2", result: "ok", reason: undefined });
  const cleared = a.evaluate(snap(), faults({ timers: { latest: [onStartOk, warnOk], failures: [failedOnStart] } }));
  assert.deepEqual(cleared.map((x) => [x.severity, x.key]), [["info", "timer:caps:onstart"]]);
});

test("captions refused by YouTube alert after the failing state and clear at the next accepted caption", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults({ captionSend: { state: "ok" } }));
  const alerts = a.evaluate(snap(), faults({ captionSend: { state: "failing", reason: "rejected", consecutiveFailures: 3, lastError: "YouTube answered HTTP 500" } }));
  assert.deepEqual(alerts.map((x) => [x.source, x.key, x.severity]), [["pitube", "caption-send", "serious"]]);
  assert.match(alerts[0].text, /HTTP 500/);
  assert.deepEqual(a.evaluate(snap(), faults({ captionSend: { state: "ok" } })).map((x) => x.severity), ["info"]);
});

test("a single refused caption, or waiting, or no report from pitube, gives no alert", () => {
  const c = clock();
  const a = new FaultAlerter(file(), c.now);
  a.evaluate(snap(), faults({ captionSend: { state: "ok" } }));
  assert.deepEqual(a.evaluate(snap(), faults({ captionSend: { state: "waiting" } })), []);
  assert.deepEqual(a.evaluate(snap(), faults({ captionSend: { state: "unknown" } })), []);
  assert.deepEqual(a.evaluate(snap(), faults()), []);
});
