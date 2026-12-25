/**
 * Connection indicators for the operator alert box. pinotify reads pigateway's own status with a view-level key
 * and passes a small snapshot on to the box. pinotify never changes anything in pigateway, never polls the hardware
 * itself, and says "unknown" (never the last known value) when pigateway does not answer.
 *
 * AV rack rule (Juha 2026-12-22): ATEM, encoder and sound system are off outside services. An unreachable one is
 * shown as "off" (grey) and raises no alert.
 */
import type { BroadcastLine, IndicatorSnapshot } from "./screen.js";

export interface GatewayPollerOptions {
  /** pigateway base URL, for example http://192.0.2.10:3000 (from the environment, never in the repo). */
  baseUrl: string;
  /** View-level key for pigateway (Bearer). */
  viewKey?: string | undefined;
  intervalMs: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Called on every look. faults is pigateway's faults block (null when pigateway did not answer or has none). */
  onSnapshot: (snapshot: IndicatorSnapshot, faults: unknown | null) => void;
}

type Json = Record<string, unknown>;
type Connection = { id: string; state: "connected" | "off" | "waiting" | "unknown" };

const BROADCAST_STATES: readonly string[] = ["none", "not_ready", "ready", "live", "ended", "unknown"];
const ENCODER_STATES: readonly string[] = ["sending", "not_sending", "unknown"];

/** The broadcast line from pigateway's body. Anything that does not check out reads as unknown. */
export function mapBroadcastLine(raw: unknown): BroadcastLine {
  const unknown: BroadcastLine = { state: "unknown", id: null, title: null, startsAt: null, missing: [], encoder: "unknown" };
  if (typeof raw !== "object" || raw === null) return unknown;
  const o = raw as Json;
  if (typeof o["state"] !== "string" || !BROADCAST_STATES.includes(o["state"])) return unknown;
  const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : null);
  const missing = Array.isArray(o["missing"]) ? (o["missing"] as unknown[]).filter((m): m is string => typeof m === "string").slice(0, 5).map((m) => m.slice(0, 100)) : [];
  return {
    state: o["state"] as BroadcastLine["state"],
    id: text(o["id"], 100),
    title: text(o["title"], 200),
    startsAt: text(o["startsAt"], 40),
    missing,
    encoder: typeof o["encoder"] === "string" && ENCODER_STATES.includes(o["encoder"]) ? (o["encoder"] as BroadcastLine["encoder"]) : "unknown"
  };
}

/** Maps pigateway's /api/v1/connections items to the box's indicator row. Missing items read as "unknown". */
export function mapConnections(body: unknown, now = Date.now()): IndicatorSnapshot {
  const items: Connection[] = Array.isArray((body as Json | undefined)?.["items"])
    ? ((body as Json)["items"] as Array<Json>)
        .filter((i) => typeof i["id"] === "string")
        .map((i) => ({ id: i["id"] as string, state: (["connected", "off", "waiting"].includes(i["state"] as string) ? i["state"] : "unknown") as Connection["state"] }))
    : [];
  const get = (id: string): Connection["state"] => items.find((i) => i.id === id)?.state ?? "unknown";
  // Rack devices: off is shown as grey and raises nothing. Cameras and the captions chain: off is a problem.
  const rack = (id: string): "ok" | "off" | "unknown" => (get(id) === "connected" ? "ok" : get(id) === "off" ? "off" : "unknown");
  const watched = (ids: string[]): "ok" | "problem" | "waiting" | "unknown" => {
    const states = ids.map(get);
    if (states.some((s) => s === "off")) return "problem";
    if (states.every((s) => s === "connected")) return "ok";
    // Captions closed on purpose (no speech): not a fault, grey, no alert.
    if (states.every((s) => s === "connected" || s === "waiting") && states.includes("waiting")) return "waiting";
    return "unknown";
  };
  return {
    at: now,
    gateway: "ok",
    indicators: [
      { id: "atem", label: "ATEM", state: rack("atem") },
      { id: "encoder", label: "Encoder", state: rack("encoder") },
      { id: "soundweb", label: "Sound system", state: rack("soundweb") },
      { id: "cam1", label: "Camera 1", state: watched(["cam1"]) },
      { id: "cam2", label: "Camera 2", state: watched(["cam2"]) },
      { id: "captions", label: "Captions (voice, auditor)", state: watched(["pivoice", "auditor"]) },
      { id: "youtube", label: "YouTube", state: watched(["youtube"]) }
    ],
    broadcast: mapBroadcastLine((body as Json | undefined)?.["broadcast"])
  };
}

/** The gateway answered nothing usable: every indicator is unknown. */
export function unknownSnapshot(now = Date.now()): IndicatorSnapshot {
  const ids: Array<[string, string]> = [
    ["atem", "ATEM"], ["encoder", "Encoder"], ["soundweb", "Sound system"], ["cam1", "Camera 1"],
    ["cam2", "Camera 2"], ["captions", "Captions (voice, auditor)"], ["youtube", "YouTube"]
  ];
  return {
    at: now,
    gateway: "unknown",
    indicators: ids.map(([id, label]) => ({ id, label, state: "unknown" as const })),
    broadcast: { state: "unknown", id: null, title: null, startsAt: null, missing: [], encoder: "unknown" }
  };
}

export class GatewayPoller {
  private timer: NodeJS.Timeout | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GatewayPollerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** One poll. Never throws: a failure becomes an "unknown" snapshot. */
  async pollOnce(): Promise<IndicatorSnapshot> {
    const url = `${this.options.baseUrl.replace(/\/+$/, "")}/api/v1/connections`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.options.viewKey) headers.authorization = `Bearer ${this.options.viewKey}`;
    try {
      const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.options.timeoutMs ?? 4000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const snapshot = mapConnections(body);
      this.options.onSnapshot(snapshot, (body as Json | undefined)?.["faults"] ?? null);
      return snapshot;
    } catch {
      // Logged without the address or the key: only the fact that the gateway did not answer.
      const snapshot = unknownSnapshot();
      this.options.onSnapshot(snapshot, null);
      return snapshot;
    }
  }

  start(): void {
    if (this.timer) return;
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), this.options.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
