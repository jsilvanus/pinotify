/**
 * Connection indicators for the operator alert box. pinotify reads pigateway's own status with a view-level key
 * and passes a small snapshot on to the box. pinotify never changes anything in pigateway, never polls the hardware
 * itself, and says "unknown" (never the last known value) when pigateway does not answer.
 *
 * AV rack rule (Juha 2026-12-22): ATEM, encoder and sound system are off outside services. An unreachable one is
 * shown as "off" (grey) and raises no alert.
 */
import type { IndicatorSnapshot } from "./screen.js";

export interface GatewayPollerOptions {
  /** pigateway base URL, for example http://192.0.2.10:3000 (from the environment, never in the repo). */
  baseUrl: string;
  /** View-level key for pigateway (Bearer). */
  viewKey?: string | undefined;
  intervalMs: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onSnapshot: (snapshot: IndicatorSnapshot) => void;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null;

/** Maps pigateway's /api/v1/status to the box's indicator row. Missing fields read as "unknown". */
export function mapStatus(status: unknown, now = Date.now()): IndicatorSnapshot {
  const s: Json = isObj(status) ? status : {};
  const at = (k: string): Json | undefined => (isObj(s[k]) ? (s[k] as Json) : undefined);
  const rackState = (connected: unknown, configured: unknown = true): "ok" | "off" | "unknown" => {
    if (typeof connected === "boolean") return connected ? "ok" : "off";
    return configured === false ? "off" : "unknown";
  };
  const camera = (id: string): "ok" | "problem" | "unknown" => {
    const cams = Array.isArray(s["cameras"]) ? (s["cameras"] as Json[]) : [];
    const cam = cams.find((c) => c["id"] === id);
    const connection = typeof cam?.["connection"] === "string" ? (cam["connection"] as string) : undefined;
    if (!connection) return "unknown";
    if (["connected", "ok", "online", "streaming"].includes(connection)) return "ok";
    if (["disconnected", "offline", "error", "failed", "frozen"].includes(connection)) return "problem";
    return "unknown";
  };
  const atem = at("atem");
  const encoder = at("encoder");
  const sound = at("pisound");
  const voice = at("pivoice");
  const transcripts = at("transcripts");
  const source = isObj(transcripts?.["source"]) ? (transcripts?.["source"] as Json) : undefined;
  const youtube = at("youtube");
  const ytState = typeof youtube?.["state"] === "string" ? (youtube["state"] as string) : undefined;

  return {
    at: now,
    gateway: "ok",
    indicators: [
      { id: "atem", label: "ATEM", state: rackState(atem?.["connected"], atem?.["configured"]) },
      { id: "encoder", label: "Encoder", state: rackState(encoder?.["connected"], encoder?.["configured"]) },
      { id: "soundweb", label: "Sound system", state: rackState(sound?.["connected"]) },
      { id: "cam1", label: "Camera 1", state: camera("cam1") },
      { id: "cam2", label: "Camera 2", state: camera("cam2") },
      {
        id: "captions",
        label: "Captions (voice, auditor)",
        state: typeof voice?.["connected"] === "boolean" && typeof source?.["connected"] === "boolean"
          ? (voice["connected"] && source["connected"] ? "ok" : "problem")
          : "unknown"
      },
      {
        id: "youtube",
        label: "YouTube",
        state: ytState === undefined ? "unknown" : ["error", "failed"].includes(ytState) ? "problem" : "ok"
      }
    ]
  };
}

/** The gateway answered nothing usable: every indicator is unknown. */
export function unknownSnapshot(now = Date.now()): IndicatorSnapshot {
  const ids: Array<[string, string]> = [
    ["atem", "ATEM"], ["encoder", "Encoder"], ["soundweb", "Sound system"], ["cam1", "Camera 1"],
    ["cam2", "Camera 2"], ["captions", "Captions (voice, auditor)"], ["youtube", "YouTube"]
  ];
  return { at: now, gateway: "unknown", indicators: ids.map(([id, label]) => ({ id, label, state: "unknown" as const })) };
}

export class GatewayPoller {
  private timer: NodeJS.Timeout | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GatewayPollerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** One poll. Never throws: a failure becomes an "unknown" snapshot. */
  async pollOnce(): Promise<IndicatorSnapshot> {
    const url = `${this.options.baseUrl.replace(/\/+$/, "")}/api/v1/status`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.options.viewKey) headers.authorization = `Bearer ${this.options.viewKey}`;
    try {
      const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.options.timeoutMs ?? 4000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const snapshot = mapStatus(await res.json());
      this.options.onSnapshot(snapshot);
      return snapshot;
    } catch {
      // Logged without the address or the key: only the fact that the gateway did not answer.
      const snapshot = unknownSnapshot();
      this.options.onSnapshot(snapshot);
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
