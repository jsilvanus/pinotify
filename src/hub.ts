import {
  NotifyConfigError,
  buildNotifyAdapters,
  createCooldown,
  createJsonFileStore,
  createMemoryStore,
  createNotifyService,
  createRateLimiter,
  createSecretBox,
  validateContact,
  validateProvider,
  withFixedContacts,
  type Adapters,
  type Channel,
  type Contact,
  type SendResult,
  type Store
} from "@jsilvanus/notify-core";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import {
  buildTunnusAdapters,
  validateTunnusProvider,
  TunnusConfigError,
  type TunnusConfig,
  type TunnusSecrets
} from "./tunnus.js";

export class HubError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export interface OutboxMessage {
  at: number;
  channel: Channel;
  to: string;
  subject?: string | undefined;
  text: string;
}

export interface ProviderStatus {
  configured: boolean;
  provider?: string;
  config?: Record<string, unknown>;
  /** Which secrets are set. The values are never returned. */
  secretsSet?: Record<string, boolean>;
  channels: Channel[];
  simulated: boolean;
}

export interface HubOptions {
  store?: Store;
  fetchImpl?: typeof fetch;
  transportFactory?: (opts: object) => { sendMail: (mail: object) => Promise<{ messageId?: string }> };
  now?: () => number;
}

/** The superuser contact comes from the environment only. Setting an address counts as consent. */
export function superuserContact(config: AppConfig): Contact[] {
  const { name, email, sms } = config.superuser;
  if (!email && !sms) return [];
  return [
    validateContact({
      slug: "superuser",
      name: name ?? "Superuser",
      email: email ?? null,
      smsNumber: sms ?? null,
      consentEmail: Boolean(email),
      consentSms: Boolean(sms),
      active: true
    })
  ];
}

export function buildStore(config: AppConfig, now?: () => number): Store {
  if (!config.secretKey) {
    if (config.mode === "production") throw new Error("PINOTIFY_SECRET_KEY is required in production");
    return createMemoryStore(now ? { now } : {});
  }
  const secretBox = createSecretBox(config.secretKey);
  return createJsonFileStore({ path: join(config.dataDir, "notify.enc"), secretBox, ...(now ? { now } : {}) });
}

export class NotifyHub {
  readonly store: Store;
  readonly contacts: Store["contacts"];
  private service: ReturnType<typeof createNotifyService> | null = null;
  private adapters: Adapters = {};
  private simulated = false;
  private readonly outbox: OutboxMessage[] = [];
  private readonly now: () => number;
  private readonly hourly: ReturnType<typeof createRateLimiter>;
  private readonly daily: ReturnType<typeof createRateLimiter>;
  private readonly cooldown: ReturnType<typeof createCooldown>;

  constructor(private readonly config: AppConfig, private readonly opts: HubOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.store = opts.store ?? buildStore(config, opts.now);
    this.contacts = withFixedContacts(this.store.contacts, superuserContact(config));
    this.hourly = createRateLimiter({ limit: config.limits.perHour, windowMs: 3_600_000, now: this.now });
    this.daily = createRateLimiter({ limit: config.limits.perDay, windowMs: 86_400_000, now: this.now });
    this.cooldown = createCooldown({ cooldownMs: config.cooldownMs, now: this.now });
  }

  /** (Re)build the adapters from the stored provider. Call after the provider changes. */
  async reload(): Promise<void> {
    const rec = await this.store.provider.get();
    if (rec) {
      if (rec.provider === "tunnus") {
        this.adapters = buildTunnusAdapters(rec.config as TunnusConfig, rec.secrets as TunnusSecrets, {
          fetchImpl: this.opts.fetchImpl
        });
      } else {
        this.adapters = buildNotifyAdapters(rec.provider, rec.config, rec.secrets, {
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
          ...(this.opts.transportFactory ? { transportFactory: this.opts.transportFactory } : {})
        });
      }
      this.simulated = false;
    } else if (this.config.tunnus?.token) {
      this.adapters = buildTunnusAdapters(
        this.config.tunnus,
        { relayToken: this.config.tunnus.token },
        { fetchImpl: this.opts.fetchImpl }
      );
      this.simulated = false;
    } else if (this.config.mode === "simulation") {
      this.adapters = {
        email: this.simAdapter("email"),
        sms: this.simAdapter("sms"),
        notification: this.simAdapter("notification")
      };
      this.simulated = true;
    } else {
      this.adapters = {};
      this.simulated = false;
    }
    this.service = createNotifyService({
      adapters: this.adapters,
      limits: this.config.limits,
      cooldownMs: this.config.cooldownMs,
      now: this.now,
      onLog: (entry) => {
        // Only slugs and outcomes are logged, never addresses or message text.
        void this.store.log.append(entry).catch(() => {});
      }
    });
  }

  private simAdapter(channel: Channel) {
    return {
      channel,
      provider: "simulation",
      send: async (msg: { to: string; subject?: string; text: string }) => {
        this.outbox.push({ at: this.now(), channel, to: msg.to, subject: msg.subject, text: msg.text });
        if (this.outbox.length > 200) this.outbox.shift();
        return { id: `sim-${this.outbox.length}` };
      }
    };
  }

  getOutbox(): OutboxMessage[] {
    return [...this.outbox].reverse();
  }

  async send(req: { channel: Channel; contact: string; text: string; subject?: string; trigger?: string }): Promise<SendResult> {
    if (!this.service) await this.reload();

    if (req.channel === "notification") {
      const contact = await this.contacts.get(req.contact);
      if (!contact) throw new HubError(404, `Unknown contact "${req.contact}"`);
      const base = {
        at: this.now(),
        channel: "notification" as Channel,
        contactSlug: contact.slug,
        trigger: req.trigger ?? "manual"
      };
      const finish = (result: SendResult) => {
        void this.store.log.append({ ...base, status: result.status, providerId: result.providerId, error: result.error }).catch(() => {});
        return result;
      };

      if (!contact.active) return finish({ status: "skipped_inactive" });
      const consented = contact.consentNotification ?? (contact.consentEmail || contact.consentSms || true);
      if (!consented) return finish({ status: "skipped_no_consent" });
      const adapter = this.adapters.notification;
      if (!adapter) return finish({ status: "skipped_no_provider" });

      const key = `notification:${contact.slug}`;
      if (!this.cooldown.take(`${key}:${req.text}`)) return finish({ status: "cooldown" });
      if (!this.hourly.take(`${key}:h`) || !this.daily.take(`${key}:d`)) return finish({ status: "rate_limited" });

      try {
        const target = contact.slug;
        const res = await adapter.send({
          to: target,
          text: req.text,
          ...(req.subject ? { subject: req.subject } : {})
        });
        return finish({ status: "sent", providerId: res?.id });
      } catch (err) {
        return finish({ status: "failed", error: String((err as Error)?.message ?? err).slice(0, 200) });
      }
    }

    const contact = await this.contacts.get(req.contact);
    if (!contact) throw new HubError(404, `Unknown contact "${req.contact}"`);
    return this.service!.send({
      channel: req.channel,
      contact,
      text: req.text,
      ...(req.subject ? { subject: req.subject } : {}),
      trigger: req.trigger ?? "manual"
    });
  }

  async saveContact(input: unknown): Promise<Contact> {
    try {
      return await this.contacts.save(validateContact(input));
    } catch (err) {
      if (err instanceof NotifyConfigError) throw new HubError(400, err.message);
      if (err instanceof Error && /set by the environment/.test(err.message)) throw new HubError(409, err.message);
      throw err;
    }
  }

  async deleteContact(slug: string): Promise<void> {
    try {
      if (!(await this.contacts.delete(slug))) throw new HubError(404, `Unknown contact "${slug}"`);
    } catch (err) {
      if (err instanceof Error && /set by the environment/.test(err.message)) throw new HubError(409, err.message);
      throw err;
    }
  }

  /** Save the provider. Secrets left out keep their stored value (they are write-only). */
  async saveProvider(input: unknown): Promise<ProviderStatus> {
    const isTunnus = input && typeof input === "object" && (input as { provider?: string }).provider === "tunnus";
    let checked: { provider: string; config: Record<string, unknown>; secrets: Record<string, string> };

    try {
      if (isTunnus) {
        checked = validateTunnusProvider(input);
        const existing = await this.store.provider.get();
        const secrets = {
          ...(existing && existing.provider === "tunnus" ? existing.secrets : {}),
          ...checked.secrets
        };
        buildTunnusAdapters(checked.config as TunnusConfig, secrets as TunnusSecrets, {
          fetchImpl: this.opts.fetchImpl
        });
        await this.store.provider.save({ provider: "tunnus", config: checked.config, secrets });
      } else {
        checked = validateProvider(input);
        const existing = await this.store.provider.get();
        const secrets = { ...(existing && existing.provider === checked.provider ? existing.secrets : {}), ...checked.secrets };
        // Building the adapters validates the whole setting (for example a Brevo key is required).
        buildNotifyAdapters(checked.provider, checked.config, secrets, {
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
          ...(this.opts.transportFactory ? { transportFactory: this.opts.transportFactory } : {})
        });
        await this.store.provider.save({ provider: checked.provider, config: checked.config, secrets });
      }
    } catch (err) {
      if (
        err instanceof NotifyConfigError ||
        err instanceof TunnusConfigError ||
        (err instanceof Error && /^(brevo|smtp|tunnus):/.test(err.message))
      ) {
        throw new HubError(400, err.message);
      }
      throw err;
    }
    await this.reload();
    return this.providerStatus();
  }

  async deleteProvider(): Promise<ProviderStatus> {
    await this.store.provider.delete();
    await this.reload();
    return this.providerStatus();
  }

  async providerStatus(): Promise<ProviderStatus> {
    if (!this.service) await this.reload();
    const rec = await this.store.provider.get();
    const channels = (Object.keys(this.adapters) as Channel[]).filter((c) => this.adapters[c]);
    if (!rec) {
      if (this.config.tunnus?.token) {
        return {
          configured: true,
          provider: "tunnus",
          config: { url: this.config.tunnus.url, from: this.config.tunnus.from, tenant: this.config.tunnus.tenant },
          secretsSet: { relayToken: true },
          channels,
          simulated: false
        };
      }
      return { configured: false, channels, simulated: this.simulated };
    }
    return {
      configured: true,
      provider: rec.provider,
      config: rec.config,
      secretsSet: Object.fromEntries(Object.entries(rec.secrets).map(([k, v]) => [k, Boolean(v)])),
      channels,
      simulated: false
    };
  }

  async log(limit: number) {
    return this.store.log.list(limit);
  }

  async purgeLog(): Promise<number> {
    return this.store.log.purge(this.config.logDays);
  }
}
