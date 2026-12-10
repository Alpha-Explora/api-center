---
title: Shared runtimes decision register
status: active
authority: normative
owner: platform-maintainers
audience: [engineers, maintainers, agents]
last_verified: "2026-12-11"
verification: repository
sources: [packages/runtime/src, apps/email/src, apps/sms/src, apps/otp/src, apps/geo/src, docs/adr/0010-provider-neutral-boundaries.md]
---
# Shared runtimes decision register

## Context

The shared runtime package (`packages/runtime`) and the email, SMS, OTP and geolocation runtimes recorded their non-obvious decisions in code comments. [ADR-0011](0011-no-prose-comments.md) removes prose comments from code, so those decisions live here. Each entry states what the code does and why.

## Decision

### Caller context

- The gateway signs a short-lived caller context: a compact JWS with alg EdDSA (Ed25519) and typ `apicenter-context+jwt`. Keys are public JWKs selected by kid from `APICENTER_RUNTIME_CONTEXT_PUBLIC_KEYS`, and malformed key configuration throws instead of accepting nothing. The maximum lifetime is 300 s and the clock skew allowance is 5 s.
- Every verification failure throws. A context that is present but invalid never degrades to "absent". Production requires a context. Outside production a direct call without one acts as a fixed local caller.
- Records are scoped to the owner group (the organization, unless the project was migrated) and the project. Any service in the same project and environment can read records another service in that project created.
- The project's display name is one line with no control characters, at most 80 characters, and otherwise undefined, so callers fall back to their own name.

### Responses, tokens and pools

- The final response for a request no route answered, or an error a route did not handle, is built in the callback of Express's `app.handle`, not in error middleware. It runs last whatever order the runtime registers its routes in. Every runtime answers in the shared envelope, never Express's HTML page, and never returns an internal error message.
- Admin and internal tokens are compared by hashing both values and then using `timingSafeEqual`, so the comparison takes the same time whatever the candidate. An unset expected token matches nothing.
- Postgres pools verify the server certificate in production. `DATABASE_SSL_CA` adds a CA (escaped newlines are accepted, so it fits one environment variable). `DATABASE_SSL_REJECT_UNAUTHORIZED=false` is the explicit opt-out: the connection stays encrypted, and a warning is logged once per process. An `sslmode` in the connection string wins. Every pool has an `error` listener, because without one an idle client that loses its connection ends the process. The log never contains the connection string or query text.
- In-memory caches and rate-limit buckets are LRU-capped (10,000 entries by default), so caller-chosen keys cannot grow memory without bound.

### Idempotency and limits

- An idempotent write is claim, limit, execute, then store the response. A refused or failed limit, or an error that proves nothing happened, releases the claim so the same key may retry. An error after which the write may have happened records the outcome as unknown. If storing the response fails, the lease expires into an unknown outcome.
- Messaging failures: a provider that refused the message or is not configured (`not_sent`) releases the key. Any other failure is `unknown`, because the message may have been delivered.
- Request fingerprints sort object keys at every depth, so bodies that differ only in key order match.
- Shared stores keep idempotency claims and fixed-window limits in each runtime's own schema. Runtime database roles may select, insert and update but never delete: a released claim is marked `released`, and an expired one is overwritten by the next claim. Clearing a project's sender or OTP settings therefore upserts nulls. A response already stored for a claim is kept.
- Per-recipient rate-limit keys normalise the recipient (so `" +63 917-123-4567"` and `"+639171234567"` share a limit) and are scoped to the caller's project and environment, so one tenant cannot use up another's limit for a number.

### Providers

- Only the adapters know a provider's API. Runtimes send through one interface, and `SMS_PROVIDER` / `EMAIL_PROVIDER` select the adapter. Every send records one latency metric whatever the adapter.
- Only a 4xx says the provider refused a message. A 5xx, or a success without a message ID, leaves the outcome unknown. Provider answers are logged and never returned (ADR-0010).
- From headers reduce the display name to one line of printable text without quotes, angle brackets or backslashes, so it cannot change the address or add a header.
- Delivery events: the gateway verifies the provider's signature, translates the callback into an APICenter delivery event and posts it to `/delivery-events` with the internal token. The runtime checks the token itself rather than relying on network policy, and production refuses every event while the token is unset. The event's message ID is the provider's; the store resolves it to APICenter's.

### Email

- A send has at most 50 recipients (the provider's per-message limit). The daily limit counts recipients, so one message to many addresses uses as much as many messages.
- Sending reserves a `pending` row in one short transaction under the project's advisory lock, then calls the provider with no lock or transaction held. It stores the provider's ID beside APICenter's and marks the row `queued`, or `failed` when the provider throws. Failed sends do not count toward the limit. If marking the row failed itself fails, it stays `pending` and keeps counting (fails safe).
- Outside production an unconfigured provider records the message without sending it.
- Platform messages (console invites) are recorded under a dedicated platform owner, not a control-plane application, because no gateway-signed context exists for them. The sender and daily limit are the runtime defaults unless project `apicenter-platform` has a sender. The per-recipient rate limit still applies, so no caller can flood an inbox through the platform sender. `fromName` shows the inviter and `replyTo` takes replies.

### Test environments

- A test-environment send to a recipient the project has not registered is recorded but never delivered. A test OTP for such a recipient returns its code instead of sending it, so test automation can still verify.

### SMS

- A project environment may pin a sender ID. Once pinned every send uses it, and a request naming another is refused. Without one only the platform's sender may be named: messages go out on APICenter's Twilio account, so a free-form sender ID would let a tenant send as any brand. Alphanumeric IDs are 1–11 letters, digits or spaces with at least one letter.

### OTP

- Codes are stored as HMAC-SHA256 of `otpId:code` (keyed with `OTP_HASH_SECRET`), never in plaintext.
- One statement counts the attempt and marks the challenge used when the hash matches, or expired when a wrong code uses the last attempt. Concurrent verifications wait on the row lock, so exactly one succeeds. A failed verification is an error response (400 or 404), never 200 with `verified: false`.
- The attempt cap defaults to 5 and may be set from 1 to 10. Without a cap, a 4-digit code with a one-hour expiry allowed about 300 guesses at the verify rate limit.
- Policy precedence: the request's `digits` and `ttlSeconds`, then project settings, then platform defaults, all within platform bounds. The attempt cap and template always apply. A settings PUT replaces the whole configuration.
- The template is one line of body text around the code, with no links, web or email addresses or phone numbers, because it is sent from APICenter's own SMS and email senders. A project name containing any of those falls back to "APICenter". The project's name leads the email (sender, subject, body), because recipients are the project's users, and a footer says APICenter sent it. Placeholder braces allow spaces but not newlines, matching the database check.

### Geolocation

- A timeout that aborts the request, a circuit breaker and metrics wrap the provider interface, so every adapter gets them.
- "No result" and "invalid request" are answers about the request: they settle inside the breaker as values, return 404 or 400, and are never retried or counted as provider failures.
- Production never falls back to the mock provider.
- The result cache is LRU with 10,000 entries by default (`GEO_CACHE_MAX_ENTRIES`).

## Consequences

Changing one of these behaviours means writing a superseding ADR and changing the code in the same pull request.
