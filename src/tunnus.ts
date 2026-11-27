export interface TunnusConfig {
  url?: string | undefined;
  from?: string | undefined;
  tenant?: string | undefined;
  [key: string]: unknown;
}

export interface TunnusSecrets {
  relayToken?: string | undefined;
  [key: string]: unknown;
}

export interface TunnusAdapterOptions {
  fetchImpl?: typeof fetch | undefined;
}

export class TunnusConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TunnusConfigError";
  }
}

const DEFAULT_TUNNUS_URL = "https://kehitys.riihimaenseurakunta.fi/identity";
const DEFAULT_TUNNUS_FROM = "Tunnus (Riihimäen seurakunta) <oidc-no-reply@riihimaenseurakunta.fi>";
const DEFAULT_TENANT = "riihimaki";

function cleanUrl(raw?: string): string {
  const u = (raw ?? "").trim() || DEFAULT_TUNNUS_URL;
  return u.replace(/\/+$/, "");
}

function cleanFrom(raw?: string): string {
  return (raw ?? "").trim() || DEFAULT_TUNNUS_FROM;
}

export function validateTunnusProvider(input: unknown): {
  provider: "tunnus";
  config: TunnusConfig;
  secrets: Record<string, string>;
} {
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const c = (obj["config"] && typeof obj["config"] === "object" ? obj["config"] : {}) as Record<string, unknown>;
  const s = (obj["secrets"] && typeof obj["secrets"] === "object" ? obj["secrets"] : {}) as Record<string, unknown>;

  const url = typeof c["url"] === "string" && c["url"].trim() ? c["url"].trim() : DEFAULT_TUNNUS_URL;
  if (!/^https?:\/\//.test(url)) {
    throw new TunnusConfigError("tunnus: url must be an http or https URL");
  }

  const from = typeof c["from"] === "string" && c["from"].trim() ? c["from"].trim() : DEFAULT_TUNNUS_FROM;
  const tenant = typeof c["tenant"] === "string" && c["tenant"].trim() ? c["tenant"].trim() : DEFAULT_TENANT;

  const relayToken = typeof s["relayToken"] === "string" && s["relayToken"].trim() ? s["relayToken"].trim() : "";

  return {
    provider: "tunnus",
    config: { url, from, tenant },
    secrets: relayToken ? { relayToken } : {}
  };
}

export function createTunnusEmailAdapter(opts: {
  url: string;
  token: string;
  from?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}) {
  const fetchFn = opts.fetchImpl ?? fetch;
  const endpoint = `${cleanUrl(opts.url)}/api/mail`;
  const sender = cleanFrom(opts.from);

  return {
    channel: "email" as const,
    provider: "tunnus",
    send: async (msg: { to: string; subject?: string | undefined; text: string; html?: string | undefined }) => {
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.token}`
        },
        body: JSON.stringify({
          from: sender,
          to: [msg.to],
          subject: msg.subject || msg.text.slice(0, 80),
          text: msg.text,
          ...(msg.html ? { html: msg.html } : {})
        })
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new Error("Tunnus mail relay: unauthorized");
        if (res.status === 404) throw new Error("Tunnus mail relay endpoint not found (404)");
        if (res.status === 429) throw new Error("Tunnus mail relay: rate limited");
        const body = await res.json().catch(() => ({}));
        const errMessage = (body as { error?: string })?.error ?? `HTTP ${res.status}`;
        throw new Error(`Tunnus mail relay failed: ${errMessage}`);
      }

      const data = (await res.json().catch(() => ({}))) as { id?: string; messageId?: string };
      return { id: data.id ?? data.messageId ?? "tunnus-mail-sent" };
    }
  };
}

export function createTunnusSmsAdapter(opts: {
  url: string;
  token: string;
  fetchImpl?: typeof fetch | undefined;
}) {
  const fetchFn = opts.fetchImpl ?? fetch;
  const endpoint = `${cleanUrl(opts.url)}/api/sms`;

  return {
    channel: "sms" as const,
    provider: "tunnus",
    send: async (msg: { to: string; text: string }) => {
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.token}`
        },
        body: JSON.stringify({
          to: [msg.to],
          text: msg.text
        })
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new Error("Tunnus SMS: unauthorized");
        if (res.status === 404) throw new Error("Tunnus SMS endpoint not found or not enabled (404)");
        if (res.status === 429) throw new Error("Tunnus SMS: rate limited");
        const body = await res.json().catch(() => ({}));
        const errMessage = (body as { error?: string })?.error ?? `HTTP ${res.status}`;
        throw new Error(`Tunnus SMS failed: ${errMessage}`);
      }

      const data = (await res.json().catch(() => ({}))) as { id?: string; messageId?: string };
      return { id: data.id ?? data.messageId ?? "tunnus-sms-sent" };
    }
  };
}

export function createTunnusNotificationAdapter(opts: {
  url: string;
  token: string;
  tenant?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}) {
  const fetchFn = opts.fetchImpl ?? fetch;
  const baseUrl = cleanUrl(opts.url);
  const tenant = opts.tenant || DEFAULT_TENANT;

  return {
    channel: "notification" as const,
    provider: "tunnus",
    send: async (msg: { to: string; subject?: string | undefined; text: string; trigger?: string | undefined }) => {
      // 1. Dispatch event to Tunnus webhook / notification bus
      const eventEndpoint = `${baseUrl}/api/events`;
      const eventRes = await fetchFn(eventEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.token}`
        },
        body: JSON.stringify({
          event: msg.trigger || "notify.alert",
          tenant,
          asset: { slug: msg.to },
          context: {
            title: msg.subject || "Notification",
            text: msg.text,
            channel: "notification"
          }
        })
      });

      // 2. Also attempt Web Push if the recipient looks like a user identifier
      const pushEndpoint = `${baseUrl}/api/push/send`;
      let pushOk = false;
      try {
        const pushRes = await fetchFn(pushEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${opts.token}`
          },
          body: JSON.stringify({
            userId: msg.to,
            notification: {
              title: msg.subject || "Pi Ecosystem Alert",
              body: msg.text
            }
          })
        });
        pushOk = pushRes.ok;
      } catch {
        // Push endpoint is optional; continue if event succeeded
      }

      if (!eventRes.ok && !pushOk) {
        if (eventRes.status === 401 || eventRes.status === 403) throw new Error("Tunnus notifications: unauthorized");
        if (eventRes.status === 404) throw new Error("Tunnus events endpoint not found (404)");
        const body = await eventRes.json().catch(() => ({}));
        const errMessage = (body as { error?: string })?.error ?? `HTTP ${eventRes.status}`;
        throw new Error(`Tunnus notification failed: ${errMessage}`);
      }

      const eventData = (await eventRes.json().catch(() => ({}))) as { id?: string; eventId?: string };
      return { id: eventData.id ?? eventData.eventId ?? "tunnus-notification-dispatched" };
    }
  };
}

export function buildTunnusAdapters(
  config: TunnusConfig,
  secrets: TunnusSecrets,
  opts: TunnusAdapterOptions = {}
) {
  const token = secrets.relayToken;
  if (!token) {
    throw new TunnusConfigError("tunnus: relayToken is required");
  }
  const url = cleanUrl(config.url);
  const from = cleanFrom(config.from);
  const tenant = config.tenant || DEFAULT_TENANT;

  return {
    email: createTunnusEmailAdapter({ url, token, from, fetchImpl: opts.fetchImpl }),
    sms: createTunnusSmsAdapter({ url, token, fetchImpl: opts.fetchImpl }),
    notification: createTunnusNotificationAdapter({ url, token, tenant, fetchImpl: opts.fetchImpl })
  };
}
