---
title: Management console decision register
status: active
authority: normative
owner: platform-maintainers
audience: [engineers, maintainers, agents]
last_verified: "2026-12-11"
verification: repository
sources: [apps/management/src, apps/management/tests/unit/src/architecture.test.ts, docs/adr/0013-gateway-decision-register.md]
---
# Management console decision register

## Context

The management console (`apps/management`) recorded its non-obvious decisions in code comments. [ADR-0011](0011-no-prose-comments.md) removes prose comments from code, so those decisions live here. Each entry states what the code does and why.

## Decision

### Sign-in and sessions

- Sign-in starts with a verified Google ID token and a membership check. The console then issues its own session: a short Ed25519-signed token (`MANAGEMENT_SESSION_SIGNING_KEY`, a single-line private JWK with a kid) in an HttpOnly cookie, valid for 12 hours. That keeps a person signed in across tabs for a working day instead of the hour a Google ID token lasts. The cookie is named with `__Host-` on HTTPS (Secure, host-only, `Path=/`) and plainly on `http://localhost`.
- The console forwards the session to the gateway as `X-APICenter-User-Session`. The gateway verifies it with `MANAGEMENT_SESSION_PUBLIC_KEYS` and checks the member's roles and status on every request, so removing or suspending someone takes effect at once. The console's proxy only requires a signed-in session: the gateway enforces every role and acts as that member, not as the platform.
- Only a missing or rejected credential answers 401, the one status that signs the browser out. A failed membership lookup answers 503, so the console retries. A known person without access answers 403. Broken sign-in settings and anything else answer 500, so a server fault never reads as "sign in again". Errors are classified by type, never by message.
- Each sign-in or sign-out starts a new epoch. A 401 ends the session only if the request was sent in the session still in use, so a request sent before a sign-in finished says nothing about the current one.
- On sign-in or sign-out every cached query is cleared, so nothing of another person's shows. The console's first queries already count as signed in, because the gate sets the session in a layout effect, before children's passive effects run.
- Requests that change something must come from the console's own pages. The session cookie is `SameSite=Lax`, and a POST, PUT or DELETE naming another origin is refused anyway. Requests without browser origin headers pass, because they cannot carry the cookie.
- Google sign-in is required on the live environment, on Cloud Run (`K_SERVICE` is set) and on any public base URL that is not localhost. One function decides the auth mode for both the pages and the `/api/local` routes, so they never disagree. The management layout reads deployment settings per request, because prerendering would bake in the build machine's values.
- Membership lookups are cached for 60 seconds per email, and failed lookups are not cached. A timeout or a busy gateway is retried once, because a cold gateway took about 11 s to answer in production. Platform operators also read the organization list directly, so an organization they just created appears in the switcher at once.
- Deployment settings (how the console reaches the gateway) are served by a platform-only route, never rendered into the Settings page, because a server component's output reaches every visitor, signed in or not.

### Architecture

- Views (`features/*/views/**`) and shared components (`components/**`) render; they do not fetch. They read and change data only through view-model hooks, so each query is defined once and each change refreshes the cache in one place. Views never invalidate queries themselves. A unit test enforces this and lists the few components allowed to use React Query directly.
- Nothing a `"use client"` module imports, directly or transitively, may be under `lib/server`, so server code (the platform secret, `google-auth-library`) stays out of browser bundles. Every `lib/server` module imports `server-only`; the unit test reports the import chain sooner than the build.
- Query keys nest under the organization, project and environment, so invalidating a scope refreshes everything under it. Changes that may have partly applied (a batch of grants, a decision someone else already made) refresh on failure too.
- The capability catalogue and plans change only with a gateway release, so they stay fresh for 5 minutes. Other queries use the 30-second default.
- Paged lists are read whole only for pickers and navigation, and that read fails loudly after 50 pages of 200 rows rather than showing a silent subset.
- Values sent as one path segment through the control-plane proxy must use the proxy's character set. Plus-addressed emails and E.164 numbers fit, and pages check the same rule before offering an action.
- The console validates capability configuration bodies itself, because the gateway passes them through unvalidated. Its rules mirror the runtimes' (for example OTP templates and SMS sender IDs).
- Retries apply only to failures that may clear by themselves: the network, a timeout, 408, 429, or a busy or restarting gateway. They honour `Retry-After`, otherwise doubling from one second with jitter. A non-JSON error body is usually a proxy's HTML page and is never shown to people.

### Behaviour people see

- An unknown role is never read as "no role". While roles load, or when loading fails, the console shows loading or an error rather than every control disabled.
- A control the person's role does not allow stays visible, disabled, and says why.
- Inline failures are never hidden behind an empty state. A failure that may clear by itself says so and offers Try again; the gateway's error code stays under Details for support.
- Secrets (keys, signing secrets) are shown exactly once. Only a verifier is stored, so the dialog can only be closed with "I stored it".
- Destructive or hard-to-reverse actions ask first. Anything in live, and turning something off, is confirmed; enabling in test is immediate. A change that makes an enforcing live quota refuse more requests asks first.
- Live is marked red wherever it is selected. Features that are built but not open yet show as "coming soon", and in live as "not available in live yet".
- A create that answers 200 with a failed provisioning status is a failure, not a new endpoint.
- Remembered choices (folded explainers, the last environment, the chosen organization) are conveniences: without storage the console still works.
- Platform payout changes (resolving a payout, payout settings) are for platform operators only, because they move the platform's money and need the provider's dashboard.

## Consequences

Changing one of these behaviours means writing a superseding ADR and changing the code in the same pull request.
