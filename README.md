# pinotify

Notification service for the Raspberry Pi production ecosystem (`piecosystem`): email, SMS and notifications now, phone calls later. Other pi* services (for example `pirundown`) ask pinotify to tell a person something; pinotify decides nothing about *when*. Supports **Tunnus** (`https://kehitys.riihimaenseurakunta.fi/identity`) delivery endpoints (`/api/mail`, `/api/sms`, `/api/events`, `/api/push/send`), as well as [`@jsilvanus/notify-core`](https://github.com/jsilvanus/notify-core) adapters (Brevo email and SMS, SMTP email), with consent checks, cooldown, rate limits, and encryption at rest.

Node 22+ (Node 24 on the Pi), ESM, TypeScript, Fastify, pnpm, EUPL-1.2. Port `3109`.

**Status: ready for deployment.** Tunnus integration tested for email, SMS, and notifications; simulation mode and Brevo/SMTP adapters verified.

## What it does

- `POST /api/v1/notify` sends a message to a contact (by slug) on `email`, `sms`, or `notification`. Consent per channel, an active flag, a per-contact cooldown and hourly/daily caps are checked before any provider call.
- Supported providers:
  - **Tunnus** (`provider: "tunnus"`): Seurakunta identity and notification relay (`/api/mail`, `/api/sms`, `/api/events`, `/api/push/send`) authenticated via `MAIL_RELAY_TOKEN`.
  - **Brevo**: Transactional email and SMS.
  - **SMTP**: Standard SMTP relay.
- Contacts and the provider setting are managed over the API (admin token). Provider secrets are write-only: they are never returned, and leaving them out of an update keeps the stored value.
- The **superuser** contact comes only from the environment (`PINOTIFY_SUPERUSER_*`) and cannot be edited or replaced over the API. Everyone else is configured through the API/UI.
- **Data at rest:** contacts, the provider setting and the attempt log are one JSON file (`PINOTIFY_DATA_DIR/notify.enc`) encrypted as a whole with AES-256-GCM, key from `PINOTIFY_SECRET_KEY`. The file is private (0600) and replaced atomically. A wrong key is an error; the file is never overwritten silently. Keep a copy of the key outside the Pi.
- The attempt log keeps contact slugs, channel, outcome and trigger only. No addresses, no message text. Entries are purged after `PINOTIFY_LOG_DAYS` (90).
- **Simulation mode** (default): no real sends. Messages are kept in memory and listed at `GET /api/v1/outbox`. **Production mode** refuses to start without `PINOTIFY_ADMIN_TOKEN` and `PINOTIFY_SECRET_KEY`.

## Tokens

- `PINOTIFY_ADMIN_TOKEN`: everything (contacts, provider, log, send).
- `PINOTIFY_SEND_TOKEN`: only `POST /api/v1/notify`. Give this one to other services.
- `PINOTIFY_SCREEN_TOKEN`: the operator alert box's own token. Accepted only on the screen channel's view routes (`GET /api/v1/screen/alerts`, `…/stream`, `/api/v1/screen/indicators`, and `POST …/alerts/:id/received`), in every access mode. Refused on every other route, including publishing an alert. It must differ from the admin and send tokens.

Both are Bearer tokens on every `/api` request. Without tokens only simulation mode is open.

### Access levels (`PINOTIFY_ACCESS_ENFORCE`)

Shared contract: `piecosystem docs/access-levels.md`. Levels: view < content-creation < operate < setup < admin, one key each: `PINOTIFY_KEY_VIEW`, `PINOTIFY_KEY_CONTENT_CREATION`, `PINOTIFY_KEY_OPERATE`, `PINOTIFY_KEY_SETUP`, `PINOTIFY_KEY_ADMIN`.

- `off` (default): the tokens above, unchanged.
- `log`: the level check runs and logs refusals, but still serves.
- `on`: 401 without a known key, 403 for a key of too low a level. The tokens above are then ignored.

Classes: `POST /api/v1/notify` operate; contacts (all reads and writes) admin; `PUT`/`DELETE /api/v1/provider` setup; log and outbox view. `/health` and `/openapi.json` stay open.

## Run

```
pnpm install
cp .env.example .env     # edit; never commit it
pnpm run build && pnpm start        # or: pnpm dev
pnpm test
pnpm cli -- help                    # or: node bin/pinotify.mjs help
```

```
pinotify add warden --email warden@example.org --consent-email --name Warden
pinotify send email warden "Candles are still on in the church"
pinotify contacts
pinotify log 10
```

The HTTP contract is `openapi/openapi.json` (also served at `/openapi.json`).

## Operator screen channel

Short alerts for the operator PC's alert box (the `simple-alert-box` app), which is independent of picontrol. Any pi* app with the operate key can publish; the box reads the stream with the view key.

- `POST /api/v1/screen/alerts` (operate): `severity` (`info`, `warning`, `serious`), `source` (short app name), `title` (max 80), `text` (max 300), optional `key` (repeats with the same key are one alert on the box).
- `GET /api/v1/screen/alerts/stream` (view): Server-Sent Events; `Last-Event-ID` replays missed alerts. `GET /api/v1/screen/alerts` lists the recent ones (view).
- `POST /api/v1/screen/alerts/:id/received` (view): the box confirms it showed an alert. Only the count and the time of the newest receipt are kept, with the alert, in memory.

- **Indicators:** when `PINOTIFY_GATEWAY_URL` is set, pinotify reads pigateway's `/api/v1/connections` every `PINOTIFY_GATEWAY_POLL_MS` (default 15 s) with the view key `PINOTIFY_GATEWAY_VIEW_KEY`, and sends a small `indicators` event on the same stream: ATEM, encoder, sound system, cameras 1 and 2, the captions chain and YouTube. Each is `ok`, `problem`, `waiting`, `off` or `unknown`. `waiting` is grey and raises nothing: the captions chain is closed on purpose while there is no speech (pigateway closes the caption stream after the idle time). A stream that fails while a voice session is open is `problem`. The snapshot also carries `broadcast`: the selected YouTube broadcast in plain words (`none`, `not_ready` with what is `missing`, `ready`, `live`, `ended` or `unknown`), its title and start time, and whether the encoder is `sending`, `not_sending` (normal until just before the start) or `unknown`. It is taken from pitube's report via pigateway, with no extra YouTube calls. An unreachable ATEM, encoder or sound system is `off` (AV rack rule), and no alert comes from it. When pigateway does not answer, every indicator is `unknown`, never the last known value. `GET /api/v1/screen/indicators` (view) returns the latest snapshot.

Alerts are kept in memory (the newest 200) and lost on restart. Nothing is written to disk and alerts are never logged. Without access levels (`off`) the screen routes take either token.

## Contacts are personal data

Keep them out of git, memory files and chat. Consent is stored per channel on each contact; a contact without consent for a channel cannot receive on it. Setting `PINOTIFY_SUPERUSER_EMAIL` or `_SMS` counts as that person's consent for that channel.

## Not built yet

- Phone calls (Siptel or Telnyx EU adapter in `notify-core`).
- A UI for contacts and provider (the API is ready for one in `picontrol`).
- Users and groups: for now anyone with the admin token can manage all contacts. Users and groups are planned in the Pi ecosystem.
- Deployment unit for the Pi (user systemd service, like the other apps) and registration in `piecosystem`.
- Callers: a rule in `pirundown` that reads the candle world state (from `piperception` through `pigateway`) and calls pinotify.
- **Future work, deliberately not started:** moving LCYT's `lcyt-notify` plugin onto `@jsilvanus/notify-core`. It comes only after pinotify works on the Pi and Juha says go.
