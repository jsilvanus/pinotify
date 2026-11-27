process.env["NODE_ENV"] = "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  buildTunnusAdapters,
  validateTunnusProvider,
  TunnusConfigError
} from "../src/tunnus.js";

const ADMIN = { authorization: "Bearer admin-token" };
const SEND = { authorization: "Bearer send-token" };

function baseConfig(extra: Record<string, string> = {}) {
  return loadConfig({
    PINOTIFY_ADMIN_TOKEN: "admin-token",
    PINOTIFY_SEND_TOKEN: "send-token",
    PINOTIFY_COOLDOWN_MS: "0",
    ...extra
  });
}

const contact = {
  slug: "warden",
  name: "Warden",
  email: "warden@example.test",
  smsNumber: "+358 40 123 4567",
  consentEmail: true,
  consentSms: true
};

test("tunnus: validateTunnusProvider applies defaults and validates URLs", () => {
  const parsed = validateTunnusProvider({
    provider: "tunnus",
    config: {},
    secrets: { relayToken: "secret-relay-token" }
  });
  assert.equal(parsed.provider, "tunnus");
  assert.equal(parsed.config.url, "https://kehitys.riihimaenseurakunta.fi/identity");
  assert.equal(parsed.config.tenant, "riihimaki");
  assert.equal(parsed.secrets["relayToken"], "secret-relay-token");

  assert.throws(
    () => validateTunnusProvider({ provider: "tunnus", config: { url: "not-a-url" } }),
    TunnusConfigError
  );
  assert.throws(
    () => buildTunnusAdapters({ url: "https://example.test" }, {}),
    TunnusConfigError
  );
});

test("tunnus: email, sms and notification adapters dispatch to Tunnus endpoints with bearer token", async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

  const fakeFetch = (async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url, headers: init.headers, body });

    if (url.endsWith("/api/mail")) {
      return new Response(JSON.stringify({ id: "mail-id-123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (url.endsWith("/api/sms")) {
      return new Response(JSON.stringify({ id: "sms-id-456" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (url.endsWith("/api/events")) {
      return new Response(JSON.stringify({ id: "event-id-789" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (url.endsWith("/api/push/send")) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as unknown as typeof fetch;

  const adapters = buildTunnusAdapters(
    { url: "https://tunnus.example.test/identity", from: "Test <no-reply@example.test>", tenant: "riihimaki" },
    { relayToken: "my-relay-token" },
    { fetchImpl: fakeFetch }
  );

  // 1. Email
  const emailRes = await adapters.email.send({
    to: "warden@example.test",
    subject: "Alert",
    text: "Test email message"
  });
  assert.equal(emailRes.id, "mail-id-123");
  assert.equal(calls[0]!.url, "https://tunnus.example.test/identity/api/mail");
  assert.equal(calls[0]!.headers["Authorization"], "Bearer my-relay-token");
  assert.deepEqual(calls[0]!.body.to, ["warden@example.test"]);
  assert.equal(calls[0]!.body.subject, "Alert");
  assert.equal(calls[0]!.body.text, "Test email message");

  // 2. SMS
  const smsRes = await adapters.sms.send({
    to: "+358401234567",
    text: "Test SMS message"
  });
  assert.equal(smsRes.id, "sms-id-456");
  assert.equal(calls[1]!.url, "https://tunnus.example.test/identity/api/sms");
  assert.equal(calls[1]!.headers["Authorization"], "Bearer my-relay-token");
  assert.deepEqual(calls[1]!.body.to, ["+358401234567"]);
  assert.equal(calls[1]!.body.text, "Test SMS message");

  // 3. Notification
  const notifRes = await adapters.notification.send({
    to: "warden",
    subject: "App Alert",
    text: "Event payload",
    trigger: "rundown.warning"
  });
  assert.equal(notifRes.id, "event-id-789");
  assert.equal(calls[2]!.url, "https://tunnus.example.test/identity/api/events");
  assert.equal(calls[2]!.headers["Authorization"], "Bearer my-relay-token");
  assert.equal(calls[2]!.body.event, "rundown.warning");
  assert.equal(calls[2]!.body.tenant, "riihimaki");
  assert.equal(calls[2]!.body.context.text, "Event payload");
});

test("tunnus: API integration via PUT /api/v1/provider and POST /api/v1/notify (email, sms, notification)", async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

  const fakeFetch = (async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url, headers: init.headers, body });
    return new Response(JSON.stringify({ id: "tunnus-res-1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as unknown as typeof fetch;

  const { app } = buildApp(baseConfig(), { fetchImpl: fakeFetch });

  // Add contact
  await app.inject({ method: "POST", url: "/api/v1/contacts", headers: ADMIN, payload: contact });

  // Configure provider: tunnus
  const setProvider = await app.inject({
    method: "PUT",
    url: "/api/v1/provider",
    headers: ADMIN,
    payload: {
      provider: "tunnus",
      config: {
        url: "https://kehitys.riihimaenseurakunta.fi/identity",
        from: "Riihimäen seurakunta <no-reply@riihimaenseurakunta.fi>",
        tenant: "riihimaki"
      },
      secrets: { relayToken: "test-relay-token" }
    }
  });

  assert.equal(setProvider.statusCode, 200);
  const status = setProvider.json();
  assert.equal(status.configured, true);
  assert.equal(status.provider, "tunnus");
  assert.deepEqual(status.secretsSet, { relayToken: true });
  assert.deepEqual(status.channels.sort(), ["email", "notification", "sms"]);

  // Test send email through Tunnus
  const emailRes = await app.inject({
    method: "POST",
    url: "/api/v1/notify",
    headers: SEND,
    payload: { channel: "email", contact: "warden", text: "Email text", subject: "Subject" }
  });
  assert.equal(emailRes.statusCode, 200);
  assert.equal(emailRes.json().status, "sent");

  // Test send SMS through Tunnus
  const smsRes = await app.inject({
    method: "POST",
    url: "/api/v1/notify",
    headers: SEND,
    payload: { channel: "sms", contact: "warden", text: "SMS text" }
  });
  assert.equal(smsRes.statusCode, 200);
  assert.equal(smsRes.json().status, "sent");

  // Test send notification through Tunnus
  const notifRes = await app.inject({
    method: "POST",
    url: "/api/v1/notify",
    headers: SEND,
    payload: { channel: "notification", contact: "warden", text: "Notification text", trigger: "pirundown" }
  });
  assert.equal(notifRes.statusCode, 200);
  assert.equal(notifRes.json().status, "sent");

  // Verify all 4 outgoing calls were dispatched (mail, sms, events, push)
  assert.equal(calls.length, 4);
  assert.equal(calls[0]!.url, "https://kehitys.riihimaenseurakunta.fi/identity/api/mail");
  assert.equal(calls[1]!.url, "https://kehitys.riihimaenseurakunta.fi/identity/api/sms");
  assert.equal(calls[2]!.url, "https://kehitys.riihimaenseurakunta.fi/identity/api/events");
  assert.equal(calls[3]!.url, "https://kehitys.riihimaenseurakunta.fi/identity/api/push/send");

  for (const c of calls) {
    assert.equal(c.headers["Authorization"], "Bearer test-relay-token");
  }

  await app.close();
});

test("tunnus: environment configuration activates Tunnus provider when no stored provider is set", async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

  const fakeFetch = (async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    calls.push({ url, headers: init.headers, body: init?.body ? JSON.parse(init.body) : {} });
    return new Response(JSON.stringify({ id: "env-tunnus-1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as unknown as typeof fetch;

  const cfg = baseConfig({
    PINOTIFY_TUNNUS_URL: "https://identity.local",
    PINOTIFY_TUNNUS_TOKEN: "env-relay-token"
  });

  const { app } = buildApp(cfg, { fetchImpl: fakeFetch });
  await app.inject({ method: "POST", url: "/api/v1/contacts", headers: ADMIN, payload: contact });

  const prov = (await app.inject({ url: "/api/v1/provider", headers: ADMIN })).json();
  assert.equal(prov.configured, true);
  assert.equal(prov.provider, "tunnus");

  const sent = await app.inject({
    method: "POST",
    url: "/api/v1/notify",
    headers: SEND,
    payload: { channel: "email", contact: "warden", text: "Sent via env tunnus" }
  });
  assert.equal(sent.statusCode, 200);
  assert.equal(sent.json().status, "sent");
  assert.equal(calls[0]!.headers["Authorization"], "Bearer env-relay-token");

  await app.close();
});

test("simulation: notification channel lands in outbox", async () => {
  const { app } = buildApp(baseConfig());
  await app.inject({ method: "POST", url: "/api/v1/contacts", headers: ADMIN, payload: contact });

  const res = await app.inject({
    method: "POST",
    url: "/api/v1/notify",
    headers: SEND,
    payload: { channel: "notification", contact: "warden", text: "Simulated notification" }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status, "sent");

  const outbox = (await app.inject({ url: "/api/v1/outbox", headers: ADMIN })).json();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].channel, "notification");
  assert.equal(outbox[0].text, "Simulated notification");

  await app.close();
});
