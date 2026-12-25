/**
 * Operator alerts for faults that pigateway reports. pinotify compares each look with the last one and publishes
 * one alert per fault to the operator screen channel (src/screen.ts). It also says when a fault has cleared.
 *
 *   frozen camera   picam says "frozen" (no debounce: picam already waited 30 s)
 *   captions        the captions chain is "problem" for 60 s (a quiet church is "waiting", never a fault)
 *   lost connection cam1/cam2 link "problem" for 60 s (the AV rack is "off" when switched off, never a fault)
 *   timer failed    a timer's run failed: one alert per failed run that has not been reported yet, but a fault that
 *                   is already active gives no new alert for its next failure. A failure between two looks still
 *                   gives an alert, found by its run id.
 *   pigateway down  the status feed did not answer for 60 s: one alert, not one per device behind it
 *
 * Not faults: "waiting" captions, and the ATEM, encoder and sound system while the AV rack is off.
 * What has been reported is kept in a small file, so a restart does not repeat old alerts. On the very first
 * run, failures that already exist are recorded without alerts.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { IndicatorSnapshot, Severity } from "./screen.js";

export interface AlertDraft {
  severity: Severity;
  source: string;
  key: string;
  title: string;
  text: string;
}

export interface CameraFaultIn {
  id: string;
  state: "ok" | "degraded" | "frozen" | "unknown";
}

export interface TimerResultIn {
  timerId: string;
  timerName: string;
  phase: string;
  runId: string;
  result: "ok" | "failed";
  finishedAt: string;
  reason?: string;
  oneTime: boolean;
}

export interface FaultsIn {
  cameras: CameraFaultIn[];
  captions?: { state: "ok" | "failing" | "waiting" | "unknown"; reason?: string | null; since?: number | null };
  captionSend?: { state: "ok" | "failing" | "waiting" | "unknown"; reason?: string | null; consecutiveFailures?: number; lastError?: string | null };
  timers: { latest: TimerResultIn[]; failures: TimerResultIn[] };
  stale: { cameras: boolean; timers: boolean };
}

interface LevelState {
  active: boolean;
  pendingSince: number | null;
}

interface TimerState {
  active: boolean;
  reported: string[];
}

interface AlertState {
  initialized: boolean;
  levels: Record<string, LevelState>;
  timers: Record<string, TimerState>;
}

export const DEBOUNCE_MS = 60_000;
const ONE_TIME_CLEAR_MS = 24 * 60 * 60 * 1000;
const REPORTED_MAX = 100;
const TITLE_MAX = 80;

const emptyState = (): AlertState => ({ initialized: false, levels: {}, timers: {} });

export class FaultAlerter {
  #state: AlertState;

  constructor(
    private readonly file: string | null,
    private readonly now: () => number = Date.now,
    private readonly warn: (msg: string) => void = () => {}
  ) {
    this.#state = this.#load();
  }

  /** One look. Returns the alerts to publish, in order. Nothing is returned for unknown states. */
  evaluate(indicators: IndicatorSnapshot | null, faults: FaultsIn | null): AlertDraft[] {
    const now = this.now();
    const drafts: AlertDraft[] = [];
    const seeding = !this.#state.initialized;

    // pigateway down: the indicator snapshot says "unknown" for the gateway.
    if (indicators) {
      const gatewayDown = indicators.gateway === "unknown";
      this.#level("gateway", gatewayDown, now, DEBOUNCE_MS, drafts, seeding, {
        activate: { severity: "serious", source: "pigateway", key: "gateway-down", title: "Pi gateway not answering", text: "The status feed is unavailable, so device states are unknown." },
        clear: { severity: "info", source: "pigateway", key: "gateway-down", title: "Pi gateway answering again", text: "The status feed is back." },
      });

      const row = (id: string) => indicators.indicators.find((i) => i.id === id)?.state;
      // Captions: a chain row "problem" for 60 s, or pigateway's speech watch "failing" (already waited 90 s, so no more wait here).
      const captions = row("captions");
      const rowProblem = captions === undefined ? null : captions === "problem";
      const scratch: AlertDraft[] = [];
      this.#level("captions-row", rowProblem, now, DEBOUNCE_MS, scratch, true, captionTexts);
      const rowActive = this.#state.levels["captions-row"]?.active === true;
      const speech = faults?.captions?.state;
      // No look at the chain and no speech state: nothing to say. Otherwise the fault is on or off.
      const condition = speech === "failing" || rowActive ? true : rowProblem === null && speech === undefined ? null : false;
      this.#level("captions", condition, now, 0, drafts, seeding, captionTexts);

      // Captions sent but refused by YouTube (three in a row, or none accepted for 120 s while live). Clears at the next accepted caption.
      const sendState = faults?.captionSend?.state;
      const sendCondition = sendState === undefined || sendState === "unknown" ? null : sendState === "failing";
      this.#level("caption-send", sendCondition, now, 0, drafts, seeding, sendTexts(faults?.captionSend));
      for (const cam of ["cam1", "cam2"]) {
        const state = row(cam);
        const label = cam === "cam1" ? "Camera 1" : "Camera 2";
        this.#level(`link:${cam}`, state === undefined ? null : state === "problem", now, DEBOUNCE_MS, drafts, seeding, {
          activate: { severity: "serious", source: "pigateway", key: `link:${cam}`, title: `${label} connection lost`, text: `The gateway cannot reach ${label.toLowerCase()}.` },
          clear: { severity: "info", source: "pigateway", key: `link:${cam}`, title: `${label} connected again`, text: "The connection is back." },
        });
      }
    }

    if (faults) {
      for (const cam of faults.cameras) {
        if (cam.state === "unknown" || (cam.state !== "frozen" && cam.state !== "ok" && cam.state !== "degraded")) continue;
        const label = cam.id === "cam1" ? "Camera 1" : cam.id === "cam2" ? "Camera 2" : `Camera ${cam.id}`;
        this.#level(`frozen:${cam.id}`, cam.state === "frozen", now, 0, drafts, seeding, {
          activate: { severity: "serious", source: "picam", key: `camera-frozen:${cam.id}`, title: `${label} frozen`, text: "The picture has stopped. Picam's watchdog handles recovery." },
          clear: { severity: "info", source: "picam", key: `camera-frozen:${cam.id}`, title: `${label} moving again`, text: "The picture is live again." },
        });
      }
      if (!faults.stale.timers) this.#timers(faults.timers, now, drafts, seeding);
    }

    if (seeding) {
      // Only a look with data counts as the first run; before that nothing is learnt yet.
      if (indicators || faults) this.#state.initialized = true;
      this.#save();
      return [];
    }
    this.#save();
    return drafts;
  }

  #level(
    key: string,
    condition: boolean | null,
    now: number,
    debounceMs: number,
    drafts: AlertDraft[],
    seeding: boolean,
    texts: { activate: AlertDraft; clear: AlertDraft }
  ): void {
    if (condition === null) return;
    const st = this.#state.levels[key] ?? { active: false, pendingSince: null };
    if (condition) {
      st.pendingSince ??= now;
      if (!st.active && now - st.pendingSince >= debounceMs) {
        st.active = true;
        if (!seeding) drafts.push(clip(texts.activate));
      }
    } else {
      st.pendingSince = null;
      if (st.active) {
        st.active = false;
        if (!seeding) drafts.push(clip(texts.clear));
      }
    }
    this.#state.levels[key] = st;
  }

  #timers(t: FaultsIn["timers"], now: number, drafts: AlertDraft[], seeding: boolean): void {
    // One fault per timer phase: a later success of onStart does not clear a failed warning:30, and the reverse.
    const keys = new Set([...t.latest.map(phaseKey), ...t.failures.map(phaseKey)]);
    for (const pk of keys) {
      const [timerId, phase] = pk.split("\u0000");
      const st = this.#state.timers[pk] ?? { active: false, reported: [] };
      const latest = t.latest.find((r) => phaseKey(r) === pk);
      const failures = t.failures.filter((f) => phaseKey(f) === pk && !st.reported.includes(f.runId));
      const name = latest?.timerName ?? failures[0]?.timerName ?? timerId;
      const label = `${name} (${phase})`;

      if (seeding) {
        // First run: remember existing failures silently, so an old run is not reported as new.
        st.reported.push(...failures.map((f) => f.runId));
        st.active = latest !== undefined && isFailing(latest, now);
      } else {
        for (const f of failures) {
          if (!st.active) {
            st.active = true;
            drafts.push(timerAlert(f, label, true));
          }
          st.reported.push(f.runId);
        }
        if (latest && isFailing(latest, now) && !st.active) {
          st.active = true;
          if (!st.reported.includes(latest.runId)) st.reported.push(latest.runId);
          drafts.push(timerAlert(latest, label, true));
        }
        if (latest && !isFailing(latest, now) && st.active) {
          st.active = false;
          drafts.push(timerAlert(latest, label, false));
        }
      }
      st.reported = st.reported.slice(-REPORTED_MAX);
      this.#state.timers[pk] = st;
    }
  }

  #load(): AlertState {
    if (!this.file || !existsSync(this.file)) return emptyState();
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<AlertState>;
      return { initialized: parsed.initialized === true, levels: parsed.levels ?? {}, timers: parsed.timers ?? {} };
    } catch {
      this.warn("Fault alert state could not be read; starting again without repeating old alerts");
      return emptyState();
    }
  }

  #save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.#state), "utf8");
    } catch {
      this.warn("Fault alert state could not be saved");
    }
  }
}

function isFailing(r: TimerResultIn, now: number): boolean {
  if (r.result !== "failed") return false;
  return !(r.oneTime && now - Date.parse(r.finishedAt) >= ONE_TIME_CLEAR_MS);
}

function sendTexts(send: FaultsIn["captionSend"]): { activate: AlertDraft; clear: AlertDraft } {
  const why = send?.reason === "rejected" ? "YouTube refused the last captions." : "No caption has reached YouTube for two minutes.";
  const detail = send?.lastError ? ` Last answer: ${send.lastError}` : "";
  return {
    activate: { severity: "serious", source: "pitube", key: "caption-send", title: "Captions not reaching YouTube", text: `${why}${detail}`.slice(0, 300) },
    clear: { severity: "info", source: "pitube", key: "caption-send", title: "Captions reaching YouTube again", text: "A caption was accepted." },
  };
}

const captionTexts = {
  activate: { severity: "serious" as const, source: "pigateway", key: "captions", title: "Captions have stopped", text: "Captions are not reaching the stream. Check the captions chain." },
  clear: { severity: "info" as const, source: "pigateway", key: "captions", title: "Captions working again", text: "Captions are flowing." },
};

function phaseKey(r: Pick<TimerResultIn, "timerId" | "phase">): string {
  return `${r.timerId}\u0000${r.phase}`;
}

function timerAlert(r: TimerResultIn, name: string, failed: boolean): AlertDraft {
  const key = `timer:${r.timerId}:${r.phase}`.toLowerCase().replace(/[^a-z0-9._:-]/g, "-").slice(0, 80);
  return failed
    ? clip({ severity: "serious", source: "pitimer", key, title: `Timer failed: ${name}`, text: r.reason ?? "The run failed. See the timer's log." })
    : clip({ severity: "info", source: "pitimer", key, title: `Timer working again: ${name}`, text: "Its latest run finished." });
}

function clip(d: AlertDraft): AlertDraft {
  return { ...d, title: d.title.slice(0, TITLE_MAX) };
}
