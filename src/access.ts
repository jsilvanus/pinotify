/**
 * Access levels (shared contract: piecosystem docs/access-levels.md).
 *
 * Five levels, each including the ones below it:
 *   admin > setup > operate > content-creation > view
 *
 * Machine callers hold one static key per level, set in this service's env as
 * PINOTIFY_KEY_<LEVEL> (for example PINOTIFY_KEY_OPERATE). A key never has more than one level.
 * A token of a higher level passes every lower level's routes.
 *
 * The enforcement flag PINOTIFY_ACCESS_ENFORCE is `off` by default:
 *   off  - no check; every request is served as before.
 *   log  - the check runs and logs each request it would refuse, but still serves it.
 *   on   - refuse with 401 (no or unknown token) or 403 (token level too low).
 *
 * Sound is not a level: the sound confirmations apply at every level.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export const LEVELS = ["view", "content-creation", "operate", "setup", "admin"] as const;
export type AccessLevel = (typeof LEVELS)[number];

export type EnforceMode = "off" | "log" | "on";

const RANK: Record<AccessLevel, number> = {
  view: 0,
  "content-creation": 1,
  operate: 2,
  setup: 3,
  admin: 4,
};

export interface AccessKey {
  level: AccessLevel;
  digest: Buffer;
}

export interface AccessConfig {
  mode: EnforceMode;
  keys: AccessKey[];
}

export function levelRank(level: AccessLevel): number {
  return RANK[level];
}

/** True when a token of `have` may use a route that needs `need`. */
export function levelAtLeast(have: AccessLevel, need: AccessLevel): boolean {
  return RANK[have] >= RANK[need];
}

export function readEnforceMode(env: NodeJS.ProcessEnv = process.env, prefix = "PINOTIFY"): EnforceMode {
  const raw = (env[`${prefix}_ACCESS_ENFORCE`] ?? "").trim().toLowerCase();
  if (raw === "log" || raw === "on") return raw;
  if (raw !== "" && raw !== "off") {
    console.warn(`[${prefix}] ${prefix}_ACCESS_ENFORCE='${raw}' is not off, log or on; using off`);
  }
  return "off";
}

/** Reads <PREFIX>_KEY_<LEVEL> for every level. Empty values are ignored. */
export function readAccessKeys(env: NodeJS.ProcessEnv = process.env, prefix = "PINOTIFY"): AccessKey[] {
  const keys: AccessKey[] = [];
  for (const level of LEVELS) {
    const envName = `${prefix}_KEY_${level.replace(/-/g, "_").toUpperCase()}`;
    const value = env[envName];
    if (value !== undefined && value.trim() !== "") keys.push({ level, digest: digest(value.trim()) });
  }
  return keys;
}

export function readAccessConfig(env: NodeJS.ProcessEnv = process.env, prefix = "PINOTIFY"): AccessConfig {
  return { mode: readEnforceMode(env, prefix), keys: readAccessKeys(env, prefix) };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Maps a Bearer token to its level. Compares SHA-256 digests in constant time.
 * Returns undefined for a missing, malformed or unknown token.
 */
export function levelFromAuthorization(header: string | undefined, keys: readonly AccessKey[]): AccessLevel | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return undefined;
  const presented = digest(match[1]!.trim());
  let found: AccessLevel | undefined;
  for (const key of keys) {
    if (timingSafeEqual(presented, key.digest) && (found === undefined || RANK[key.level] > RANK[found])) {
      found = key.level;
    }
  }
  return found;
}

/**
 * Route classes, keyed by "METHOD /route/pattern". GET routes not listed default to view.
 * Any other method not listed defaults to admin (fail closed).
 */
export const ROUTE_LEVELS: Readonly<Record<string, AccessLevel>> = {
  // Sending a notification reaches a person outside the system: operate (proposal, see rollout notes)
  "POST /api/v1/notify": "operate",

  // Contact data is personal data (email, phone): admin, reads included
  "GET /api/v1/contacts": "admin",
  "GET /api/v1/contacts/:slug": "admin",
  "POST /api/v1/contacts": "admin",
  "PUT /api/v1/contacts/:slug": "admin",
  "DELETE /api/v1/contacts/:slug": "admin",

  // Operator screen channel: posting an alert is operate (the Pi apps send it); reading the box is view
  "POST /api/v1/screen/alerts": "operate",
  "GET /api/v1/screen/alerts": "view",
  "GET /api/v1/screen/alerts/stream": "view",
  "GET /api/v1/screen/indicators": "view",
  "POST /api/v1/screen/alerts/:id/received": "view",

  // Provider settings and deletes: setup
  "PUT /api/v1/provider": "setup",
  "DELETE /api/v1/provider": "setup",
};

/** Routes that answer without a token (health only). */
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set(["GET /health", "GET /openapi.json"]);

export function routeLevel(method: string, routePattern: string): AccessLevel {
  const key = `${method.toUpperCase()} ${routePattern}`;
  const declared = ROUTE_LEVELS[key];
  if (declared !== undefined) return declared;
  if (method === "GET" || method === "HEAD") return "view";
  return "admin";
}

export interface AccessDecision {
  allowed: boolean;
  /** Status the server would answer with in `on` mode. */
  status: 401 | 403 | 200;
  required: AccessLevel;
  presented: AccessLevel | undefined;
}

/** Decides one request. The caller applies the enforcement mode to the decision. */
export function decide(
  method: string,
  routePattern: string,
  authorization: string | undefined,
  keys: readonly AccessKey[]
): AccessDecision {
  const required = routeLevel(method, routePattern);
  const presented = levelFromAuthorization(authorization, keys);
  if (presented === undefined) return { allowed: false, status: 401, required, presented };
  if (!levelAtLeast(presented, required)) return { allowed: false, status: 403, required, presented };
  return { allowed: true, status: 200, required, presented };
}
