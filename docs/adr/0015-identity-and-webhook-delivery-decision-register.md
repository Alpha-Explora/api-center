---
title: Identity and webhook delivery decision register
status: active
authority: normative
owner: platform-maintainers
audience: [engineers, maintainers, agents]
last_verified: "2026-12-11"
verification: repository
sources: [apps/gauth/src, apps/webhooks/src, docs/adr/0010-provider-neutral-boundaries.md]
---
# Identity and webhook delivery decision register

## Context

The Google sign-in runtime (`apps/gauth`) and the webhook delivery service (`apps/webhooks`) recorded their non-obvious decisions in code comments. [ADR-0011](0011-no-prose-comments.md) removes prose comments from code, so those decisions live here. Each entry states what the code does and why.

## Decision

### Google sign-in (gauth)

- PKCE accepts S256 only. A `plain` challenge is the verifier itself, so anyone who sees the URL could redeem the code.
- OAuth state is signed and names the project, environment and redirect URI, so the token exchange can check them. It stays valid for 10 minutes (the time a user has to finish signing in), with 60 s of clock skew between instances. An expired state cannot be replayed into a later exchange.
- Production refuses to start without `GOOGLE_OAUTH_STATE_SECRET`. Other environments use a random key per process, so state from one local process cannot be verified by another.
- The project and environment come only from the gateway's signed context, never from the body. Production requires that context, because the gateway forwards no project headers and a header could name any project. Outside production, `X-APICenter-Project-Id` and `X-APICenter-Environment` stand in for local development.
- A registered project with its own Google client uses it. Otherwise APICenter's shared client is used, which is an intentional shared trust boundary and also the token audience. The redirect URI must be one the registration lists; when the caller omits it, the first listed URI is used.
- Team client secrets are read from Secret Manager and cached for five minutes, so a rotated secret is picked up without a redeploy. The client is created on first use, so importing the module needs no Google credentials.
- Google calls use a timeout that aborts the request, a circuit breaker and a latency metric. A 4xx from Google's token endpoint means the request can never succeed (a used or expired code, a revoked refresh token, a wrong client), so it becomes a 400 callers must not retry, carrying only Google's short error code. A 5xx or an unreadable answer becomes a 502. Google's full answer only reaches the log (ADR-0010).
- Rate limits are in memory per instance, capped by `GAUTH_RATE_LIMIT_MAX_KEYS` (10,000), so caller-chosen subjects cannot grow them without bound.
- Registrations live in Postgres when `GAUTH_DATABASE_URL` or `DATABASE_URL` is set. Production refuses to start without one.

### Webhook delivery

- Pub/Sub pushes each event to `POST /deliveries/:destinationId`. Cloud Run admits only the push service account and the gateway. The service signs the event and POSTs it to the consumer's URL.
- The service acknowledges only when the consumer returned 2xx, or when the destination is disabled or filters the event type out and the event should be dropped. Anything else makes Pub/Sub retry with backoff, then dead-letter. Secret Manager `NOT_FOUND` means no such destination; any other error is transient and retried.
- Pub/Sub is answered first and the history written afterwards without waiting, because a slow database must never delay the acknowledgement (Pub/Sub would redeliver an event the consumer already received). That needs CPU after the response, so the service runs with `run.googleapis.com/cpu-throttling: "false"`. With throttling on, a cold instance timed out connecting and the history was lost.
- Delivery history is one append-only record per attempt in this runtime's own schema (`shared_webhooks`), never the event body. Recording is best effort and never changes whether Pub/Sub retries. The pool is bounded, so a hung database fails history writes quickly. Without `DATABASE_URL`, production still delivers but keeps no history (listing answers 503) and says so at startup.
- A destination's URL, signing secrets, disabled flag and event-type filter live in one Secret Manager secret, `apicenter-webhook-<destinationId>`. The gateway writes it and this service only reads it, so delivery needs no database. Configs are cached briefly, so a burst of events costs one read. Secrets are newest first, and a rotated-out secret stays until its expiry so consumers can switch over.
- Event-type filtering happens here, not in Pub/Sub, because a subscription's filter cannot change after creation. An edit takes effect within the config cache window. `webhook.test` always passes the filter. Malformed bodies are reported by delivery, not hidden by the filter.
- Consumer URLs are untrusted. The public-address check runs at every connection, against the addresses actually dialled, because DNS can change. It includes IPv4 embedded in IPv6 (mapped, translated and the deprecated compatible form). The ranges match the gateway's upstream guard, and a unit test keeps the two in step. Redirects are not followed, a hard deadline bounds the whole exchange, and only a small slice of the response is read.
- Signing follows Standard Webhooks: HMAC-SHA256 over `${id}.${timestamp}.${body}` with the decoded `whsec_` secret, sent as one `v1,<base64>` per active secret in `webhook-signature`.

## Consequences

Changing one of these behaviours means writing a superseding ADR and changing the code in the same pull request.
