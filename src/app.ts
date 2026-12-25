import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { SecretBoxError } from "@jsilvanus/notify-core";
import type { AppConfig } from "./config.js";
import { HubError, NotifyHub, type HubOptions } from "./hub.js";
import { decide } from "./access.js";
import { ScreenError, ScreenHub, type ScreenInput } from "./screen.js";
import { GatewayPoller } from "./indicators.js";
import { FaultAlerter, type FaultsIn } from "./fault-alerts.js";
import { join } from "node:path";

type Role = "admin" | "send";

function sameToken(given: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Which role the request's bearer token grants. With no tokens configured (simulation only) everyone is admin. */
function roleOf(config: AppConfig, header: string | undefined): Role | null {
  if (!config.adminToken && !config.sendToken) return config.mode === "simulation" ? "admin" : null;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
  if (sameToken(token, config.adminToken)) return "admin";
  if (sameToken(token, config.sendToken)) return "send";
  return null;
}

/**
 * The alert box's own token (PINOTIFY_SCREEN_TOKEN) is accepted only on the screen channel's view routes:
 * list, stream, indicators and receipts. It is refused everywhere else, in every access mode.
 */
export function isScreenViewRoute(method: string, path: string): boolean {
  if (method === "GET") return path === "/api/v1/screen/alerts" || path === "/api/v1/screen/alerts/stream" || path === "/api/v1/screen/indicators";
  return method === "POST" && /^\/api\/v1\/screen\/alerts\/\d+\/received$/.test(path);
}

const CHANNELS = new Set(["email", "sms", "notification"]);

export function buildApp(config: AppConfig, opts: HubOptions = {}): { app: FastifyInstance; hub: NotifyHub } {
  const app = Fastify({ logger: { level: process.env["NODE_ENV"] === "test" ? "silent" : "info" } });
  const hub = new NotifyHub(config, opts);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HubError) return reply.status(err.statusCode).send({ error: err.message });
    if (err instanceof SecretBoxError) {
      return reply.status(500).send({ error: "Stored data cannot be decrypted (wrong PINOTIFY_SECRET_KEY?)" });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply.status(status).send({ error: status >= 500 ? "Internal error" : (err as Error).message });
  });

  // Routes under /api need a token. /api/v1/notify takes the send token; everything else needs the admin token.
  // Access levels (piecosystem docs/access-levels.md). `off` keeps the legacy token check below unchanged.
  const access = config.access ?? { mode: "off" as const, keys: [] };
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api")) return;
    const path = req.url.split("?")[0] ?? "";
    const presented = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined;
    if (config.screenToken && presented !== undefined && sameToken(presented, config.screenToken)) {
      if (isScreenViewRoute(req.method, path)) return;
      return reply.status(403).send({ error: "Forbidden" });
    }
    if (access.mode !== "off") {
      const pattern = req.routeOptions?.url ?? req.url.split("?")[0] ?? req.url;
      const decision = decide(req.method, pattern, req.headers.authorization, access.keys);
      if (decision.allowed) return;
      if (access.mode === "log") {
        req.log.warn({ event: "access_would_refuse", route: `${req.method} ${pattern}`, required: decision.required, presented: decision.presented ?? null });
        return;
      }
      return reply.status(decision.status === 403 ? 403 : 401).send({ error: decision.status === 403 ? "Forbidden" : "Unauthorized" });
    }
    const role = roleOf(config, req.headers.authorization);
    if (!role) return reply.status(401).send({ error: "Unauthorized" });
    const sendRoute = req.method === "POST" && path === "/api/v1/notify";
    // The operator screen channel takes either token, so the alert box can run with the send token only.
    const screenRoute = path === "/api/v1/screen/alerts" || path === "/api/v1/screen/alerts/stream" || /^\/api\/v1\/screen\/alerts\/\d+\/received$/.test(path);
    if (screenRoute || path === "/api/v1/screen/indicators") return;
    if (!sendRoute && role !== "admin") return reply.status(403).send({ error: "Admin token required" });
  });

  app.get("/health", async () => ({ ok: true, mode: config.mode }));
  app.get("/openapi.json", async (_req, reply) => {
    const file = new URL("../openapi/openapi.json", import.meta.url);
    return reply.type("application/json").send(readFileSync(file, "utf8"));
  });

  app.post<{ Body: { channel?: unknown; contact?: unknown; text?: unknown; subject?: unknown; trigger?: unknown } }>(
    "/api/v1/notify",
    async (req, reply) => {
      const b = req.body ?? {};
      if (typeof b.channel !== "string" || !CHANNELS.has(b.channel)) throw new HubError(400, 'channel must be "email", "sms", or "notification"');
      if (typeof b.contact !== "string" || !b.contact) throw new HubError(400, "contact (slug) is required");
      if (typeof b.text !== "string" || !b.text.trim() || b.text.length > 1000) throw new HubError(400, "text is required (max 1000 characters)");
      if (b.subject !== undefined && (typeof b.subject !== "string" || b.subject.length > 200)) throw new HubError(400, "subject must be a string (max 200)");
      if (b.trigger !== undefined && (typeof b.trigger !== "string" || b.trigger.length > 40)) throw new HubError(400, "trigger must be a short string");
      const result = await hub.send({
        channel: b.channel as "email" | "sms" | "notification",
        contact: b.contact,
        text: b.text.trim(),
        ...(b.subject ? { subject: b.subject as string } : {}),
        ...(b.trigger ? { trigger: b.trigger as string } : {})
      });
      const status = result.status === "failed" ? 502 : result.status === "rate_limited" || result.status === "cooldown" ? 429 : 200;
      return reply.status(status).send(result);
    }
  );

  app.get("/api/v1/contacts", async () => hub.contacts.list());
  app.get<{ Params: { slug: string } }>("/api/v1/contacts/:slug", async (req) => {
    const c = await hub.contacts.get(req.params.slug);
    if (!c) throw new HubError(404, `Unknown contact "${req.params.slug}"`);
    return c;
  });
  app.post<{ Body: unknown }>("/api/v1/contacts", async (req, reply) => reply.status(201).send(await hub.saveContact(req.body)));
  app.put<{ Params: { slug: string }; Body: Record<string, unknown> | undefined }>("/api/v1/contacts/:slug", async (req) =>
    hub.saveContact({ ...(req.body ?? {}), slug: req.params.slug })
  );
  app.delete<{ Params: { slug: string } }>("/api/v1/contacts/:slug", async (req, reply) => {
    await hub.deleteContact(req.params.slug);
    return reply.status(204).send();
  });

  app.get("/api/v1/provider", async () => hub.providerStatus());
  app.put<{ Body: unknown }>("/api/v1/provider", async (req) => hub.saveProvider(req.body));
  app.delete("/api/v1/provider", async () => hub.deleteProvider());

  app.get<{ Querystring: { limit?: string } }>("/api/v1/log", async (req) => {
    const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit ?? "100", 10) || 100));
    return hub.log(limit);
  });
  app.get("/api/v1/outbox", async (_req, reply) => {
    if (config.mode !== "simulation") return reply.status(404).send({ error: "Only available in simulation mode" });
    return hub.getOutbox();
  });

  // Operator screen channel (src/screen.ts): short alerts for the operator PC's alert box.
  const screen = new ScreenHub();
  app.post<{ Body: unknown }>("/api/v1/screen/alerts", async (req, reply) => {
    const body = (req.body ?? {}) as ScreenInput;
    try {
      const alert = screen.publish(body);
      return reply.status(202).send(alert);
    } catch (err) {
      if (err instanceof ScreenError) throw new HubError(err.statusCode, err.message);
      throw err;
    }
  });
  app.get<{ Querystring: { limit?: string } }>("/api/v1/screen/alerts", async (req) => {
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit ?? "50", 10) || 50));
    return screen.recent(limit);
  });
  app.post<{ Params: { id: string } }>("/api/v1/screen/alerts/:id/received", async (req, reply) => {
    const id = Number.parseInt(req.params.id, 10);
    const alert = Number.isInteger(id) ? screen.receipt(id) : undefined;
    if (!alert) throw new HubError(404, "Unknown or old alert");
    return reply.status(204).send();
  });
  app.get("/api/v1/screen/indicators", async (_req, reply) => {
    const snapshot = screen.currentIndicators();
    return snapshot ? snapshot : reply.status(404).send({ error: "No indicator snapshot yet" });
  });
  app.get("/api/v1/screen/alerts/stream", (req, reply) => {
    const lastEventId = Number.parseInt(String(req.headers["last-event-id"] ?? "0"), 10) || 0;
    screen.attach(reply, lastEventId);
    return reply;
  });

  if (config.gateway?.baseUrl) {
    // Faults (frozen camera, captions, lost link, failed timer, gateway down) become one operator alert each.
    const alerter = new FaultAlerter(join(config.dataDir, "fault-alerts.json"), Date.now, (msg) => app.log.warn(msg));
    const poller = new GatewayPoller({
      baseUrl: config.gateway.baseUrl,
      viewKey: config.gateway.viewKey,
      intervalMs: config.gateway.intervalMs,
      onSnapshot: (snapshot, faults) => {
        screen.setIndicators(snapshot);
        for (const alert of alerter.evaluate(snapshot, (faults as FaultsIn | null) ?? null)) screen.publish(alert);
      }
    });
    poller.start();
    app.addHook("onClose", async () => poller.stop());
  }

  const purge = setInterval(() => void hub.purgeLog().catch(() => {}), 6 * 3_600_000);
  purge.unref();
  app.addHook("onClose", async () => clearInterval(purge));

  return { app, hub };
}
