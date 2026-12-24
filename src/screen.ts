/**
 * Operator screen channel: short alerts from any pi* app, shown on the operator PC's alert box.
 *
 * Alerts are kept in memory only (a ring buffer, newest last) and pushed to open streams as
 * Server-Sent Events. Nothing is written to disk and no contact is involved, so a restart clears
 * the buffer. Clients reconnect and receive the recent backlog first.
 *
 * Alert text is shown on a screen in a church, so it must be plain and short. The text is never logged.
 */
import type { FastifyReply } from "fastify";

export const SEVERITIES = ["info", "warning", "serious"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface ScreenAlert {
  id: number;
  severity: Severity;
  /** Short machine name of the sending app, for example "pitube". */
  source: string;
  /** Grouping key: repeats with the same key are one alert on the box. */
  key: string;
  title: string;
  text: string;
  /** Milliseconds since epoch, set by the server. */
  at: number;
  /** Receipts from alert boxes: how many, and the newest one (milliseconds since epoch). */
  received: { count: number; lastAt: number | null };
}

export interface ScreenInput {
  severity?: unknown;
  source?: unknown;
  key?: unknown;
  title?: unknown;
  text?: unknown;
}

export class ScreenError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

const SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY_RE = /^[a-z0-9][a-z0-9._:-]{0,79}$/;
const TITLE_MAX = 80;
const TEXT_MAX = 300;
const BUFFER_MAX = 200;
const HEARTBEAT_MS = 15_000;

/** One SSE frame, already formatted. Listeners get every frame: alerts and indicator snapshots. */
type Listener = (frame: string) => void;

export interface IndicatorSnapshot {
  /** Milliseconds since epoch when this snapshot was made. */
  at: number;
  /** "ok" when the gateway answered, "unknown" when it did not: never the last known value. */
  gateway: "ok" | "unknown";
  /** "waiting": nothing is wrong and nothing is expected yet (captions closed on purpose, no speech). Grey, no alert. */
  indicators: Array<{ id: string; label: string; state: "ok" | "problem" | "off" | "waiting" | "unknown" }>;
  /** The selected YouTube broadcast in plain words; state "unknown" when pigateway has none. */
  broadcast?: BroadcastLine;
}

export interface BroadcastLine {
  state: "none" | "not_ready" | "ready" | "live" | "ended" | "unknown";
  id: string | null;
  title: string | null;
  startsAt: string | null;
  missing: string[];
  encoder: "sending" | "not_sending" | "unknown";
}

/** Default grouping key: source and title in lowercase, with runs of other characters turned into hyphens. */
function defaultKey(source: unknown, title: unknown): string {
  const raw = `${String(source)}:${String(title ?? "")}`.toLowerCase();
  return raw.replace(/[^a-z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

export function validateAlert(input: ScreenInput): Pick<ScreenAlert, "severity" | "source" | "key" | "title" | "text"> {
  if (typeof input.severity !== "string" || !(SEVERITIES as readonly string[]).includes(input.severity)) {
    throw new ScreenError(400, 'severity must be "info", "warning" or "serious"');
  }
  if (typeof input.source !== "string" || !SOURCE_RE.test(input.source)) {
    throw new ScreenError(400, "source must be a short lowercase name (a-z, 0-9, hyphen)");
  }
  const key = typeof input.key === "string" && input.key ? input.key : defaultKey(input.source, input.title);
  if (!KEY_RE.test(key)) throw new ScreenError(400, "key must be short lowercase text (a-z, 0-9, . _ : -)");
  if (typeof input.title !== "string" || !input.title.trim() || input.title.length > TITLE_MAX) {
    throw new ScreenError(400, `title is required (max ${TITLE_MAX} characters)`);
  }
  const text = input.text ?? "";
  if (typeof text !== "string" || text.length > TEXT_MAX) {
    throw new ScreenError(400, `text must be a string (max ${TEXT_MAX} characters)`);
  }
  return {
    severity: input.severity as Severity,
    source: input.source,
    key,
    title: input.title.trim(),
    text: text.trim()
  };
}

export class ScreenHub {
  private nextId = 1;
  private readonly buffer: ScreenAlert[] = [];
  private readonly listeners = new Set<Listener>();
  private indicators: IndicatorSnapshot | null = null;

  /** Latest indicator snapshot from the gateway poller (null until the first poll). */
  currentIndicators(): IndicatorSnapshot | null {
    return this.indicators;
  }

  setIndicators(snapshot: IndicatorSnapshot): void {
    this.indicators = snapshot;
    const frame = `event: indicators\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const listener of this.listeners) listener(frame);
  }

  publish(input: ScreenInput): ScreenAlert {
    const alert: ScreenAlert = {
      ...validateAlert(input),
      id: this.nextId++,
      at: Date.now(),
      received: { count: 0, lastAt: null }
    };
    this.buffer.push(alert);
    if (this.buffer.length > BUFFER_MAX) this.buffer.splice(0, this.buffer.length - BUFFER_MAX);
    const frame = `id: ${alert.id}\nevent: alert\ndata: ${JSON.stringify(alert)}\n\n`;
    for (const listener of this.listeners) listener(frame);
    return alert;
  }

  recent(limit = BUFFER_MAX): ScreenAlert[] {
    return this.buffer.slice(-Math.max(1, Math.min(limit, BUFFER_MAX)));
  }

  /** A box confirms it showed the alert. Receipts only count; nothing else comes back from a box. */
  receipt(id: number): ScreenAlert | undefined {
    const alert = this.buffer.find((a) => a.id === id);
    if (!alert) return undefined;
    alert.received = { count: alert.received.count + 1, lastAt: Date.now() };
    return alert;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Streams alerts to one HTTP response as Server-Sent Events. `lastEventId` (from the Last-Event-ID
   * header) replays only the alerts that the client has not seen yet.
   */
  attach(reply: FastifyReply, lastEventId: number): void {
    const raw = reply.raw;
    reply.hijack();
    raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    const send = (frame: string) => raw.write(frame);
    for (const alert of this.buffer) {
      if (alert.id > lastEventId) send(`id: ${alert.id}\nevent: alert\ndata: ${JSON.stringify(alert)}\n\n`);
    }
    if (this.indicators) send(`event: indicators\ndata: ${JSON.stringify(this.indicators)}\n\n`);
    raw.flushHeaders?.();
    const unsubscribe = this.subscribe(send);
    const heartbeat = setInterval(() => raw.write(": keep-alive\n\n"), HEARTBEAT_MS);
    heartbeat.unref();
    const close = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    raw.on("close", close);
    raw.on("error", close);
  }
}
