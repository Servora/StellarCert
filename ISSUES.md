# StellarCert Issue Tracker

This tracker was regenerated on 2026-12-17 from two passes on `main`:

1. A full end-to-end pass (`git pull`, a clean `docker compose up` of the whole
   stack, the full backend/frontend test suites run from a clean workspace
   install, and a live browser + API walkthrough of the certificate
   lifecycle). Three real bugs found during this pass were fixed directly
   (see below); three more were logged.
2. A systematic, file-by-file audit of every major area of the codebase
   (backend auth/security, backend certificates/webhooks/Stellar, backend
   common/infrastructure, frontend pages, frontend components/API layer,
   the Soroban smart contracts, and DevOps/CI/Docker/docs), each finding
   verified by actually reading the relevant source rather than guessed
   from naming conventions.

Earlier entries from prior tracker revisions have been superseded and are
not re-listed.

**Test results after the first pass's fixes:** backend 85/85 suites,
752/752 tests passing; frontend 27/27 suites, 197/197 tests passing; lint
and typecheck clean on both.

---

## Fixed in this pass

---

**Title:** `GET /certificates/me` returned raw entities, bypassing `CertificateMapper` — every recipient's wallet showed "Invalid Date"
**Labels:** `bug` `backend` `frontend` — **fixed**
**Body:** Reproduced live: after issuing a certificate to a fresh recipient account and opening `/wallet`, the certificate card showed "Invalid Date" instead of the issue date. Root cause: `CertificateController.getMyCertificates` (`GET /certificates/me`, the endpoint the wallet page calls) returned `certificateService.findForRecipient(...)` directly — the raw TypeORM `Certificate[]` entities — instead of passing each one through `CertificateMapper.toResponse()`, the way every other list endpoint in this controller already does (see `findAll`, `getUserCertificates`). The mapper is what adds the `issueDate`/`expiryDate` ISO-string aliases the frontend's `Certificate` type and every consumer (`CertificateWallet.tsx`, `CertificateTable.tsx`, `VerifyCertificate.tsx`, etc.) actually reads — raw entities only have `issuedAt`/`expiresAt` (`Date` objects), so `new Date(cert.issueDate)` evaluated to `new Date(undefined)`. **Fixed** in `certificate.controller.ts` by mapping each result through `this.mapper.toResponse(c)` before returning, matching the existing pattern; updated `certificate.controller.spec.ts` accordingly. Verified live post-fix: the wallet now shows the correct issue date.

---

**Title:** "Verify Certificate" page is labeled/placeholder'd as a serial-number lookup, but only the verification code actually works
**Labels:** `bug` `frontend` — **fixed**
**Body:** Reproduced live: entering a certificate's real serial number (e.g. `CERT-2026-V491X7QN`, the value shown everywhere else in the app as "Certificate Number") into the `/verify` page's "Certificate Serial Number" field — whose placeholder is a UUID-shaped example — returns "Verification Failed: Certificate not found". The backend's `GET /certificates/verify/:code` endpoint only ever looks up by `verificationCode`, a separate short alphanumeric value (e.g. `KWZ2UY33`); it has no serial-number or ID lookup path at all. **Fixed** by correcting the label, `aria-label`, placeholder, and helper copy in `VerifyCertificate.tsx` to say "Certificate Verification Code" / `KWZ2UY33` instead of "Certificate Serial Number" / a UUID example (the internal `serial` variable name and `?serial=` URL parameter were left alone, since they're not user-facing). Updated the matching label assertions in `VerifyCertificate.test.tsx`. **Note:** this copy fix was not propagated everywhere — see the open "Verifier Dashboard still instructs users to verify by serial number" and "Share Link"/"Copy Link" entries below, found during the follow-up audit.

---

**Title:** `AccountSecurity` (`/security`) page ignores dark mode entirely
**Labels:** `bug` `frontend` — **fixed**
**Body:** Reproduced live: every other page in the app renders in the app's dark theme, but `/security` rendered as a plain white card with dark gray text regardless of the theme toggle. Root cause: `AccountSecurity.tsx` was written with no `dark:` Tailwind variants at all, unlike every other page in the codebase. **Fixed** by adding the matching `dark:` variants throughout the component. Verified live post-fix in both themes. **Note:** the same class of bug was found, unfixed, on other pages during the follow-up audit — see "Admin Users page ignores dark mode", "`IssueCertificate` has no dark-mode styling", "`ErrorBoundary`'s crash fallback hardcodes light-theme colors", and "`Login` page's forgot-password prompt has no dark-mode text color" below.

---

## Backend

---

**Title:** `JwtAuthGuard` never checks the `type` claim, so a 2FA pre-auth token grants full API access, bypassing 2FA entirely
**Labels:** `security` `backend`
**Body:** `AuthService.login` (`auth.service.ts`), when `user.twoFactorEnabled` is true, signs a short-lived token with `this.jwtService.sign({ sub: user.id, type: 'pre-auth' }, { expiresIn: '5m' })` using the same `JWT_ACCESS_SECRET` the real access tokens use. `JwtAuthGuard.canActivate` (`common/guards/jwt-auth.guard.ts`) verifies the signature, blacklist status, and `ver`/tokenVersion — but never checks a `type` claim. Since the pre-auth token validates fine and `payload.sub` is present, any route protected by only `JwtAuthGuard` (no additional `RolesGuard`/role requirement) — e.g. `POST /certificates`, `GET /auth/sessions` — accepts the pre-auth token as a full bearer token. A user who knows their email+password but does not have their TOTP device can authenticate, receive the `preAuthToken` from `POST /auth/login`, and use it directly against any JwtAuthGuard-only endpoint for 5 minutes, completely bypassing the 2FA step that was supposed to gate account access.

---

**Title:** 2FA login path omits the `ver` (tokenVersion) claim, permanently locking out any 2FA user after "sign out everywhere"
**Labels:** `bug` `backend`
**Body:** `AuthService.login` builds the access/refresh token payload as `{ email, sub, role, ver: user.tokenVersion ?? 0 }`, but `AuthService.verifyTwoFactor` builds a different payload for the post-2FA tokens: `{ email, sub, role }` — no `ver` field at all. `JwtAuthGuard` treats a missing `ver` as `0` and rejects any token whose `ver` is less than the user's current `tokenVersion`. Once a 2FA-enabled user ever calls "sign out everywhere" (`SessionsService.revokeAll`, which increments `tokenVersion`), every subsequent login via the 2FA path mints tokens with `ver` defaulting to `0`, which is now less than the bumped `tokenVersion` — so `JwtAuthGuard` immediately rejects every request with "Token has been revoked," even though the user just logged in successfully with a valid password and TOTP code. The account becomes unable to authenticate until an operator manually resets `tokenVersion`.

---

**Title:** `SorobanService.getIssuerKeypair()` always signs on-chain certificate transactions with the admin key, never the actual issuer's key
**Labels:** `security` `backend`
**Body:** `backend/src/modules/stellar/services/soroban.service.ts`, `getIssuerKeypair(issuerAddress)` ignores its `issuerAddress` argument entirely and returns `this.adminKeypair`, with a comment "This is a placeholder ... we'll assume the admin keypair is used for all operations." Both `issueCertificate()` and `revokeCertificate()` call this to sign the Soroban transaction, and this path is live from real certificate issuance. The practical effect: every certificate's on-chain transaction is cryptographically signed by one shared admin wallet regardless of which issuer account is recorded as the "issuer" — there is no real per-issuer non-repudiation, defeating a core trust claim of a blockchain-based certificate platform, and a compromised admin key can forge issuance/revocation for every issuer on the platform.

---

**Title:** Registration mints a refresh token signed with the wrong secret, so newly-registered users can never use `POST /auth/refresh`
**Labels:** `bug` `backend`
**Body:** `UserAuthService.generateTokens` (`modules/users/services/user-auth.service.ts`, `register()` flow) signs both the access token and the "refresh token" with the same injected `JwtService`, configured in `AuthModule`'s `JwtModule.registerAsync` to always use `JWT_ACCESS_SECRET` — there is no `JWT_REFRESH_SECRET` involved here. But `environment.config.ts` validates `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` as independent, separately-required values, and `JwtManagementService.verifyRefreshToken` verifies refresh tokens against `JWT_REFRESH_SECRET`. When the two secrets differ (as intended), the refresh token returned from `POST /auth/register` fails verification, so the very first `POST /auth/refresh` call any freshly-registered user makes throws and returns a generic 401. New users are silently logged out as soon as their 15-minute access token expires, with no way to silently refresh — they must log in again.

---

**Title:** `TwoFactorGuard` ("2FA required for issuer/admin accounts") is never applied anywhere — dead code, no actual enforcement
**Labels:** `security` `backend`
**Body:** `modules/auth/guards/two-factor.guard.ts` implements `TwoFactorGuard`, documented as enforcing that ISSUER and ADMIN users have 2FA enabled before accessing protected resources. Grepping the entire backend shows the only matches are the guard's own file — it is never imported or passed to `@UseGuards` on any controller or route. Issuer and admin accounts can therefore issue/revoke certificates and perform all admin actions with 2FA permanently disabled, contrary to what the code's own documentation claims is enforced.

---

**Title:** Account lockout fields (`loginAttempts`, `lockedUntil`, `isLocked()`) are fully implemented but never wired into the login path
**Labels:** `bug` `backend`
**Body:** `User.entity.ts` defines `loginAttempts`, `lockedUntil`, and `isLocked()`; `UserRepository` implements `incrementLoginAttempts`, `lockAccount`, and `resetLoginAttempts`. Grepping the backend shows none of these are ever called outside their own definitions/migrations — `AuthService.validateUser`/`login` never increments attempts on a failed password check, never consults `user.isLocked()`, and never calls `lockAccount`. The only brute-force protection on `/auth/login` is IP-based rate limiting (5/min); a per-account lockout mechanism that the schema, entity, and repository were all built to support simply never executes, so a distributed attacker spreading login attempts across many IPs faces no account-level throttling at all.

---

**Title:** WebSocket notification auth (`NotificationsGateway`) doesn't check token version or account status, unlike the REST `JwtAuthGuard`
**Labels:** `security` `backend`
**Body:** `notifications.gateway.ts` authenticates socket connections via `jwtManagementService.verifyAccessToken(token)`, which only checks the token signature and the logout blacklist. This is materially weaker than `JwtAuthGuard`, which additionally reloads the user and rejects tokens whose `ver` claim is behind the user's `tokenVersion` (revoked by "sign out everywhere" or a password change) and rejects suspended/deactivated accounts. A user who is suspended, deactivated, or has triggered "sign out everywhere" keeps a live, working WebSocket notifications connection with their old access token for up to its full 15-minute lifetime, even though the same token would already be rejected on every REST endpoint.

---

**Title:** Registration/login password policy (`MinLength(6)`, no complexity) is far weaker than the password-change/reset policy
**Labels:** `security` `backend`
**Body:** `RegisterDto` and `LoginDto` validate `password` with only `@IsNotEmpty()` and `@MinLength(6)` — no uppercase/lowercase/number/special-character requirement and no `@MaxLength`. `ChangePasswordDto` and `ResetPasswordDto` require `@MinLength(8)`, `@MaxLength(128)`, and a regex enforcing uppercase+lowercase+digit+special character. A brand-new account can be created with a password as weak as `"123456"` at registration time, while the exact same user is forced into a strong password the first time they change or reset it — an inconsistent, easily-bypassed policy that defeats the purpose of the stronger rule.

---

**Title:** `CertificateRevocationService.revoke()` has no status guard, unlike `freeze`/`unfreeze`
**Labels:** `bug` `backend`
**Body:** In `certificate-revocation.service.ts`, `freeze()` requires `status === ACTIVE` and `unfreeze()` requires `status === FROZEN` before acting, but `revoke()` performs no status check at all — it loads the certificate and unconditionally sets `status = REVOKED`. `revokeWithUser` in `certificate.service.ts` calls `this.revoke(id, dto.reason)` straight after an ownership check, so this is reachable from the public revoke endpoint for any issuer. Consequence: a `FROZEN` certificate can be revoked directly, bypassing the freeze/unfreeze state machine, and an already-`REVOKED` certificate can be "re-revoked" repeatedly, each time overwriting `metadata.revocationReason`/`revokedAt` and re-firing a `CERTIFICATE_REVOKED` webhook for no new event.

---

**Title:** `AuthRateLimitMiddleware` shares one rate-limit bucket per IP across login, register, and 2FA verify — failed logins lock out registration and 2FA from the same network
**Labels:** `bug` `backend`
**Body:** `AuthRateLimitMiddleware.use` builds its cache key as `rate:auth:${ip}` with no route component, and `AuthModule.configure` applies this single middleware instance to `auth/login`, `auth/register`, and `auth/2fa/verify`. Five failed requests to any one of these three endpoints from a given IP within 60 seconds exhausts the shared counter and returns 429 for the other two as well — e.g. a user mistyping their password 5 times on `/auth/login` is then blocked from creating a brand-new account via `/auth/register`, or from completing a 2FA challenge they were mid-way through, from the same network, for up to a minute.

---

**Title:** `CacheInterceptor` sets public, shared-cacheable `Cache-Control` headers on an admin-only endpoint that returns the full issuer list
**Labels:** `security` `backend`
**Body:** `IssuersController.findAll` (`GET /issuers`, admin-only) is decorated with `@UseInterceptors(CacheInterceptor)`. `CacheInterceptor.getDefaultCacheOptions` matches this route against its hardcoded `cacheableRoutes` list and sets `Cache-Control: max-age=300, stale-while-revalidate=600` plus an `ETag`, with no `private` directive and no `Vary: Authorization`. A response containing admin-only data (the full list of issuers) is therefore marked cacheable by any shared cache or CDN sitting in front of the app, and a browser's own disk cache on a shared machine will also retain it for 5 minutes.

---

**Title:** `LoggingInterceptor.sanitizeBody` only redacts four exact top-level key names, missing the actual password/token field names used in DTOs and never recursing into nested objects
**Labels:** `security` `backend`
**Body:** `LoggingInterceptor` (globally registered via `APP_INTERCEPTOR`) logs every request body through `sanitizeBody`, which only blanks keys that are exactly `password`, `token`, `secret`, or `apiKey`, with a shallow spread — no substring matching and no recursion into nested objects/arrays. Real auth DTOs use field names like `currentPassword`, `newPassword`, `confirmPassword`, and refresh/verification flows use fields such as `refreshToken` nested inside request bodies — none of these match the exact-key check, so these values are written in cleartext to every structured log entry on every request.

---

**Title:** `WebhooksService.triggerEvent()` is never wrapped in try/catch by its callers, so a transient failure turns a successful operation into a reported error
**Labels:** `bug` `backend`
**Body:** `webhooks.service.ts`'s `triggerEvent()` queries `subscriptionRepository.createQueryBuilder(...).getMany()` with no try/catch around that query. Every caller — `CertificateIssuanceService.issue`, `CertificateRevocationService.revoke/freeze/unfreeze`, and `CertificateVerificationService.verifyCertificate` — awaits `triggerEvent` directly, with no try/catch of its own, after the certificate row has already been committed. If the subscription lookup throws (e.g. a transient DB error), the already-successful issuance/revocation/verification is reported to the API caller as a 500 error even though the underlying operation succeeded, which can cause a client to retry an operation that already happened (e.g. re-issuing a certificate, tripping duplicate detection).

---

**Title:** `CertificateRevocationService.freeze()`/`unfreeze()` fire the wrong webhook events even though the correct ones already exist
**Labels:** `bug` `backend`
**Body:** `freeze()` fires `WebhookEvent.CERTIFICATE_REVOKED` with the comment "Using existing revoked event, could add new freeze event", and `unfreeze()` fires `WebhookEvent.CERTIFICATE_ISSUED` with "could add new unfreeze event." But `WebhookEvent.CERTIFICATE_FROZEN` and `WebhookEvent.CERTIFICATE_UNFROZEN` already exist and are correctly used by `ContractEventIndexerService.applyFrozen`/`applyUnfrozen`. An issuer who freezes a certificate via the admin API gets a `certificate.revoked` webhook (falsely implying permanent revocation), and unfreezing fires `certificate.issued` (falsely implying a brand-new certificate was issued).

---

**Title:** Certificate transfers never fire any webhook event, and on-chain transfer completion sends no notification or email
**Labels:** `enhancement` `backend`
**Body:** `webhook-subscription.entity.ts`'s `WebhookEvent` enum has no `CERTIFICATE_TRANSFERRED`/equivalent value, and `certificate-transfer.service.ts` (`initiateTransfer`, `approveTransfer`, `rejectTransfer`, `cancelTransfer`) never calls `webhooksService.triggerEvent` anywhere. Additionally, `ContractEventIndexerService.applyTransferDone` updates `recipientStellarAddress` and audit-logs the change but, unlike its siblings `applyIssued`/`applyRevoked`/`applyFrozen`/`applyUnfrozen`, calls neither `sendNotification` nor `deliverEmail` — so a transfer completed by an on-chain event leaves the new owner with no notification at all.

---

**Title:** The only live certificate-expiration job never fires the `CERTIFICATE_EXPIRED` webhook, and the code that does is unreachable dead code with a reintroduced bug
**Labels:** `bug` `backend`
**Body:** `certificate-expiration.job.ts` (`@Cron(EVERY_HOUR)`) is the active expiration path — it bulk-`UPDATE`s `ACTIVE` certificates past `expiresAt` to `EXPIRED` but never calls `webhooksService.triggerEvent`. The only code that does fire that event, `JobsProcessor.handleExpiration`, is scheduled solely via `JobsService.enqueueExpirationCheck()` — which a repo-wide grep shows is never called from anywhere, so that Bull job never actually runs. Worse, `handleExpiration` also expires certificates based on a Stellar sequence-number comparison, directly contradicting the doc comment on `CertificateExpirationJob` itself warning that sequence numbers must never be used to infer certificate expiration — a landmine if anyone wires `enqueueExpirationCheck()` back in.

---

**Title:** `DuplicateDetectionService.applyRule` loads the entire certificates table into memory and runs Levenshtein comparisons synchronously on every issuance
**Labels:** `tech-debt` `backend`
**Body:** `duplicate-detection.service.ts`'s `applyRule()` runs `queryBuilder.getMany()` with no `LIMIT`, pulling every non-revoked certificate into Node memory, then runs an O(n·m) Levenshtein comparison against every one of them, for every enabled rule, on every single certificate issuance. This degrades linearly with total certificate count and will not scale past a modest number of issued certificates.

---

**Title:** Bulk CSV issuance (up to 1000 rows) multiplies the duplicate-detection full-table scan per row in the synchronous preview request
**Labels:** `bug` `backend`
**Body:** `bulk-certificate.service.ts`'s `processCsvBulk()` loops over every CSV row (up to `BULK_ISSUE_MAX_ROWS = 1000`) and calls `duplicateDetectionService.checkForDuplicates(...)` synchronously inside the HTTP request handling the dry-run preview (not inside the queued Bull job). Combined with the unbounded scan above, a 1000-row upload against a moderate-sized certificate table triggers up to 1000 full-table scans before the preview response returns, creating a severe request-latency/timeout risk and a self-inflicted DoS vector on the bulk-preview endpoint.

---

**Title:** `Certificate.verificationCount`/`verificationHistory` are permanently stuck at zero — `addVerificationRecord()` is dead code
**Labels:** `bug` `backend`
**Body:** Reproduced live: verified the same certificate three times, then re-fetched it via `/certificates/me` — `verificationCount` was still `0`. `certificate.entity.ts` defines `addVerificationRecord(verifiedBy, ipAddress, userAgent)`, which appends to `verificationHistory` and increments `verificationCount`, but it has no caller anywhere. `CertificateService.verifyCertificate` records the verification only in a separate `verifications` table and never touches the certificate row itself. The issuer-facing Profile page's "Issuer Statistics" panel shows a correct, non-zero "Total Verifications" count computed from that table directly — so the app has two different, inconsistent notions of "how many times has this certificate been verified," and the one surfaced per-certificate (wallet, `VerificationResultDto`, `CertificateSummaryDto`) is always wrong.

---

**Title:** `MetricsService.normalizeRoute` does not normalize short alphanumeric codes, so public verification/confirmation routes create unbounded Prometheus label cardinality
**Labels:** `bug` `backend`
**Body:** `MetricsMiddleware` labels every HTTP metric with `metricsService.normalizeRoute(path)`, which only collapses numeric IDs and 36-char UUIDs into placeholders — it has no rule for the short alphanumeric codes used throughout the app (certificate `verificationCode`, transfer `confirmationCode`). Every call to `GET /certificates/verify/:code` creates a brand-new, permanent time series in the request-duration/count histograms, since the raw code becomes part of the `route` label value. On a public, unauthenticated, high-traffic endpoint this is unbounded cardinality growth that can exhaust Prometheus memory/scrape time over time — effectively a metrics-based DoS vector from ordinary public traffic.

---

**Title:** `EmailQueueProcessor`'s `@Process('failed')` handler never runs — permanently-failed email jobs are invisible
**Labels:** `bug` `backend`
**Body:** `EmailQueueProcessor.handleFailedJob` is annotated `@Process('failed')`. In `@nestjs/bull`/Bull, `@Process(name)` registers a handler for jobs _added_ with that literal job name — it does not subscribe to the queue's `failed` lifecycle event. No code anywhere enqueues a job named `'failed'`, so this handler is dead and never invoked; the correct mechanism is `@OnQueueFailed()`. When an email job (password reset, verification, revocation notice, transfer confirmation) exhausts its retries, nothing logs or alerts on it.

---

**Title:** ReDoS-guard test (`safe-pattern.util.spec.ts`) is flaky under CPU load because of a fixed 100ms wall-clock timeout
**Labels:** `bug` `backend` `tests`
**Body:** Reproduced live: running the full backend suite with coverage while the host was also busy with other background work failed two tests with `PatternTimeoutError: Pattern evaluation exceeded 100ms` on a deliberately ordinary, non-malicious pattern. Re-running just those two spec files in isolation (no concurrent load) passed cleanly every time. `PATTERN_TEST_TIMEOUT_MS = 100` in `safe-pattern.util.ts` is a fixed wall-clock budget enforced via a `vm` script timeout, with no slack for system load — under coverage instrumentation plus host contention, an entirely ordinary regex match can legitimately exceed 100ms of wall-clock time. This is not just test flakiness: the same fixed budget gates real production requests (`MetadataSchemaService.validateAgainstSchema`), so a loaded production instance could start rejecting legitimate user input as a false-positive "pattern timeout" under ordinary traffic spikes.

---

**Title:** `MonitoringInterceptor` never records any metrics despite being the application's global monitoring interceptor
**Labels:** `bug` `backend`
**Body:** `MonitoringInterceptor.intercept` (registered globally in `main.ts`) computes the normalized route in both its success and error branches, but never calls `metricsService.recordHttpRequestDuration`, `recordHttpError`, or any other recording method — the value is dead-assigned and the class's own docstring ("Tracks request duration, errors...") is inaccurate. All actual HTTP metrics are instead recorded separately by `MetricsMiddleware`, making this interceptor's `MetricsService` dependency pure overhead and its purpose unfulfilled.

---

**Title:** `StellarService.verifyTransaction` hardcodes `successful: true` instead of reading Horizon's actual `successful` field
**Labels:** `bug` `backend`
**Body:** `stellar.service.ts`'s `verifyTransaction()` does `return { hash: tx.hash, successful: true, ... }` with the comment "If it exists in Horizon, it was successful" — but it never reads `tx.successful`, the actual boolean Horizon returns. Relying on "exists implies succeeded" instead of checking the field makes this verification silently wrong for any failed transaction that is returned, misreporting a failed on-chain operation as successful to any caller.

---

**Title:** `ConvertTimestampsToTimestamptz` migration's `down()` is unscoped and will corrupt any `timestamptz` column added by a later migration
**Labels:** `bug` `backend`
**Body:** `ConvertTimestampsToTimestamptz1783000200000.down()` runs a blanket `information_schema`-driven scan that converts _every_ `timestamp with time zone` column it finds back to naive `timestamp`, not just the columns this migration originally converted. Several later migrations add new `timestamptz` columns, and the project's own spec enforces that every entity date column must be `timestamptz`. If this migration is ever reverted on a database that has since run those later migrations, `down()` will silently convert those unrelated, newer `timestamptz` columns back to naive `timestamp` too.

---

**Title:** Failed certificate verification attempts are never persisted, unlike successful ones
**Labels:** `enhancement` `security` `backend`
**Body:** `certificate-verification.service.ts`'s `verifyCertificate()` saves a `Verification` row only on success; the catch block for `NotFoundException` only logs a warning with the comment "Option: Record failed verification in DB too" — it never writes one. There is no persisted trail of wrong-code guesses against `GET /certificates/verify/:code`, which removes the building block (`CertificateStatsService.getVerificationStats` already computes `failedVerifications` from this very table) needed to detect or rate-limit brute-force guessing of verification codes.

---

**Title:** `CorrelationIdMiddleware` always logs `userId: undefined` because it runs before `req.user` is populated
**Labels:** `bug` `backend`
**Body:** `CorrelationIdMiddleware.use` builds its per-request `LogContext` with `userId: (req as any).user?.id` and immediately logs "Request started". Express middleware runs before Nest guards, and `req.user` is only populated later by `JwtAuthGuard`. Every "Request started"/"Response sent" log line produced by this middleware therefore always has `userId: undefined`, even for fully authenticated requests — the one piece of information an operator most wants when tracing a specific user's activity through correlation IDs is never actually present in these two log lines.

---

**Title:** `BulkCertificateProcessor` runs CSV rows with `attempts: 1` and no per-row idempotency, so a crashed job can neither resume nor retry
**Labels:** `tech-debt` `backend`
**Body:** `bulk-certificate.processor.ts`'s `handleBulkIssuance` iterates up to 1000 rows sequentially inside one Bull job, enqueued with `{ attempts: 1, removeOnComplete: true, removeOnFail: false }`. If the worker crashes or Redis drops mid-job, there is no record of which rows already succeeded versus which were never attempted, the job is left `failed` forever, and there is no safe way to resume without risking re-issuing certificates for rows that already succeeded.

---

**Title:** `CleanupService`'s temp-file cron does not heartbeat its distributed lock, unlike the otherwise-identical `AuditCleanupJob`
**Labels:** `bug` `backend`
**Body:** `CleanupService.handleCleanup` acquires `TEMP_FILE_CLEANUP_LOCK` via `distributedLock.acquire()` (default TTL 2 minutes) and then synchronously deletes every file in the temp directory one at a time, with no call to `distributedLock.startHeartbeat(...)`. `AuditCleanupJob`, which shares the exact same lock pattern, explicitly adds a heartbeat. If the temp directory accumulates enough files that a single cleanup pass takes longer than 2 minutes, the lock silently expires mid-run and a second instance can start deleting/iterating the same directory concurrently.

---

**Title:** `WebhooksService.listFailing` includes manually-deactivated subscriptions as "failing" even when they never failed
**Labels:** `bug` `backend`
**Body:** `webhooks.service.ts`'s `listFailing()` queries subscriptions matching `{ consecutiveFailures: MoreThan(0) }` **OR** `{ isActive: false }`. The second branch matches any subscription an issuer manually disabled, not just ones auto-paused by repeated failures. Such a subscription is returned in the "currently failing" list with `consecutiveFailures: 0` and no failure timestamp/reason, surfacing a healthy, intentionally-off integration in a UI/report meant to flag broken ones.

---

**Title:** `TimeoutInterceptor` returns a 408 to the client but never cancels the still-running handler
**Labels:** `tech-debt` `backend`
**Body:** `TimeoutInterceptor.intercept` wraps `next.handle()` with RxJS `timeout(REQUEST_TIMEOUT_MS)` and converts a timeout into a 408. RxJS's `timeout` operator unsubscribes from the source observable, but since the underlying work (a DB query, an outbound HTTP call, a Stellar RPC call) is typically a `Promise`, unsubscribing does not actually stop it from running to completion — the client gets a clean 408 while the original operation keeps consuming resources in the background with no caller left to receive its result.

---

**Title:** `generateDuplicateReport`'s `duplicatesByType` always reports duplicates as "fuzzy" because `duplicateOfId` is never populated
**Labels:** `bug` `backend`
**Body:** `duplicate-detection.service.ts`'s `generateDuplicateReport()` classifies each duplicate as `cert.duplicateOfId ? 'exact' : 'fuzzy'`. `duplicateOfId` is declared on the entity but never assigned anywhere — `CertificateIssuanceService.issue()` only ever sets `isDuplicate` and `overrideReason`. Since the field is always `undefined`, every duplicate in every generated report is misreported as `'fuzzy'`, even ones that were an exact field match.

---

**Title:** Soroban/Stellar hot wallets use a fixed low transaction fee (`'100'` stroops) with no dynamic fee estimation
**Labels:** `tech-debt` `backend`
**Body:** Every Soroban contract call in `soroban.service.ts` (`deployContract`, `initializeCertificateContract`, `addIssuer`, `issueCertificate`, `revokeCertificate`, `getCertificate`, `initMultisigConfig`) hardcodes `fee: '100'`, rather than calling a fee-estimation RPC the way `StellarService.createCertificateTransaction` does. Under network congestion, a fixed low fee increases the chance that certificate issuance/revocation transactions are never included and eventually fail, surfacing as unexplained issuance failures with no indication to the operator that the fee was the cause.

---

**Title:** `SanitizeInputPipe` (HTML-escaping input sanitizer) is defined but never registered or applied anywhere
**Labels:** `tech-debt` `backend`
**Body:** `SanitizeInputPipe` recursively HTML-escapes every string in a request's value tree, but it is not registered as a global pipe and no controller applies it via `@UsePipes`. The pipe is completely inert despite its presence and doc comments implying the backend performs server-side HTML-escaping of user input. `modules/security/middleware/input-sanitization.middleware.ts` appears to be the component actually wired in for this purpose, making this pipe redundant dead code as well as a misleading signal for anyone auditing XSS defenses.

---

**Title:** `common/pipes/validation.pipe.ts`'s `ValidationPipe` is dead code, superseded by (and diverging from) `RequestValidationPipe`
**Labels:** `tech-debt` `backend`
**Body:** `backend/src/common/pipes/validation.pipe.ts` defines a `ValidationPipe` class exported from the `common` barrel but never imported or applied by any controller — the globally-registered pipe is actually `RequestValidationPipe`, a near-duplicate with different `class-validator` options and a different error message. Keeping two independently-maintained validation pipes around is a maintenance hazard: a future rule change is likely to be applied to only one, and the dead one risks being wired in by mistake with different semantics.

---

**Title:** `CertificateIssuanceService.generateVerificationCode`/`generateCertificateId` retry loops are duplicated verbatim in `CertificateService`
**Labels:** `tech-debt` `backend`
**Body:** `certificate-issuance.service.ts` and `certificate.service.ts` both define byte-for-byte identical private methods `generateVerificationCode()` and `generateCertificateId()`. This duplication means a future change to the ID/code generation scheme has to be made in two places and will silently drift if only one is updated.

---

**Title:** `BulkCertificateService.processCsvBulk` always uses `defaultDuplicateDetectionConfig`, ignoring any issuer-specific duplicate-detection configuration
**Labels:** `bug` `backend`
**Body:** Single-certificate issuance via `CertificateIssuanceService.issue()` accepts a `duplicateConfig` parameter so callers can pass issuer-specific rules, but `BulkCertificateService.processCsvBulk()` always hardcodes the default config for every row regardless of any per-issuer configuration. An issuer who has configured stricter or more lenient duplicate rules for single issuance gets silently different (always-default) behavior through CSV bulk upload.

---

**Title:** Deprecated `HttpExceptionFilter` is unused dead code with an error-response shape that diverges from `GlobalExceptionFilter`
**Labels:** `tech-debt` `backend`
**Body:** `backend/src/common/filters/http-exception.filter.ts` is marked `@deprecated` and is not referenced by any module or controller. Its error-response shape differs from `GlobalExceptionFilter`'s (no `errorCode` field at all). Leaving a fully dead, differently-shaped exception filter in the codebase risks a future `@UseFilters(HttpExceptionFilter)` being added locally to some controller, producing error responses that silently don't match the `errorCode`-based contract every client relies on.

---

**Title:** `ValidationUtils` and the `VALIDATION_UTILS`/`CRYPTO_UTILS`/`TRANSFORM_UTILS`/`STRING_UTILS` DI tokens are dead code
**Labels:** `tech-debt` `backend`
**Body:** `CommonModule` registers these four utility classes as `useValue` providers under string DI tokens and exports them, but nothing in the app ever injects them by token. `ValidationUtils`'s static methods additionally have zero callers anywhere outside their own file — a hand-rolled password-strength regex and email regex that duplicate what `class-validator` decorators already enforce on the real DTOs.

---

**Title:** Public `/versions/migration-guide` endpoint returns a fabricated migration guide for an API version (`v2`) that was never built
**Labels:** `bug` `backend`
**Body:** `ApiVersion.V2` exists in the versioning enum, but `SUPPORTED_VERSIONS = [ApiVersion.V1]` — v2 has never shipped. Despite this, `VersionService.getMigrationGuide` hardcodes a `'1-2'` guide describing specific, concrete "breaking changes" and "new features" that do not correspond to anything implemented in this codebase, served from a public, unauthenticated endpoint to any caller, including real third-party API consumers trying to plan ahead.

---

**Title:** `LoggingService`'s correlation-context map (`createContext`/`getContext`/`clearContext`) is entirely dead code, duplicating the mechanism actually used everywhere
**Labels:** `tech-debt` `backend`
**Body:** `LoggingService` maintains an internal context map populated only by `createContext()`, which is never called anywhere in application code — the correlation/request context actually read by `CorrelationIdMiddleware`, `LoggingInterceptor`, `ResponseInterceptor`, and `GlobalExceptionFilter` is instead built ad hoc as a plain object on `req.context`, bypassing `LoggingService`'s map entirely. Two parallel, disconnected notions of "request context" exist in the same codebase.

---

**Title:** `ssrf.utils.ts` IPv6 private-range upper bounds are malformed 34-hex-digit constants
**Labels:** `bug` `backend`
**Body:** `PRIVATE_IPV6_RANGES` in `ssrf.utils.ts` defines the `fe80::/10` and `fec0::/10` ranges' upper bounds as 34-hex-digit literals instead of the correct 32-hex-digit 128-bit values. Because a real parsed address can only ever produce a value within the true range, these oversized bounds happen to still block the intended ranges today (no live SSRF bypass), but the constants are factually wrong and will mislead anyone who copies this table as a reference for IPv6 range math elsewhere.

---

## Frontend

---

**Title:** `CertificateWallet`'s "Share Link"/"Copy Link" buttons generate verification URLs that can never resolve
**Labels:** `bug` `frontend`
**Body:** `CertificateWallet.tsx`'s `getVerificationUrl(cert)` builds `/verify?serial=${cert.serialNumber || cert.id}` for both the per-card "Share" action and the share-links modal. But `VerifyCertificate.tsx` forwards that value straight into a query against `GET /certificates/verify/:code`, which only ever looks up by `verificationCode` — a value never exposed on the `Certificate` type returned to the frontend at all. Every link a recipient generates from the wallet — copied to clipboard, shared via `navigator.share`, or placed in the share modal's input — points to a serial number the verify page cannot resolve, and any outside party who opens it gets a false "Certificate not found."

---

**Title:** Thrown API errors are plain objects, not `Error`/`ApiError` instances — components using `instanceof Error` silently lose the real server message
**Labels:** `bug` `frontend`
**Body:** `apiClient` in `frontend/src/api/endpoints.ts` does `throw errorData;` where `errorData` is just the parsed JSON body, never actually constructed via `new ApiError(...)` — unlike the 401-refresh-failure branch, which does build a real instance. `IncomingTransfers.tsx`'s error-message helper (`err instanceof Error && err.message ? err.message : fallback`) never matches these plain-object throws, so approving a transfer with a wrong/expired confirmation code always shows a generic fallback instead of the backend's actual reason. The same `instanceof Error` pattern recurs in `QRScannerModal.tsx`, `AccountSecurity.tsx`, `AdminAuditLogs.tsx`, and `CertificateWallet.tsx`.

---

**Title:** `IssueCertificate`'s "Issuer Name" is free text, letting any issuer attribute a certificate to a different name/organization
**Labels:** `security` `frontend`
**Body:** `IssueCertificate.tsx` pre-fills `formData.issuerName` from the logged-in user's name but leaves it as an ordinary editable input; nothing ties the certificate's displayed issuer identity back to the authenticated account beyond that one-time seed. An authenticated issuer can type an arbitrary name or organization into this field, and the certificate — shown everywhere (wallet, verify page, public share page) with that fabricated `issuerName` — will look like it came from someone else, while the audit trail only has the true `issuerId` for anyone who checks.

---

**Title:** `AccountSecurity` always reports two-factor authentication as "Disabled"
**Labels:** `bug` `security` `frontend`
**Body:** `AccountSecurity.tsx` accepts a `twoFactorEnabled` prop (default `false`) and renders "Status: Enabled/Disabled" purely from it, but the component never fetches the user's real 2FA status, and `App.tsx` mounts it at `/security` with no prop passed. Every user, regardless of their actual two-factor configuration, sees "Status: Disabled" on this page.

---

**Title:** Admin "User Management" role `<select>` and role badge only cover 3 of the 6 `UserRole` values
**Labels:** `bug` `frontend`
**Body:** `frontend/src/api/types.ts` defines six `UserRole` values, but `UserManagement.tsx`'s role `<select>` and `roleBadge()` helper only handle `admin`/`issuer`/`recipient`. For a user whose actual role is `verifier`, `auditor`, or `user`, the controlled `<select>`'s value matches no `<option>`, so the browser renders it as if "Admin" were selected while the underlying data is still the real role — an admin skimming the table can easily misread a verifier/auditor account as an admin account.

---

**Title:** Admin "Users" page and its activity modal ignore dark mode entirely
**Labels:** `bug` `frontend`
**Body:** `UserManagement.tsx` and `UserActivityModal.tsx` use `bg-white`, `text-gray-900/700/500`, `border-gray-200/300`, etc. throughout with zero `dark:` Tailwind variants — the same category of bug already fixed for `AccountSecurity.tsx` in this pass, but these two admin files were missed. Switching to dark mode and opening `/admin/users` shows the table, search/filter bar, status toggle, pagination, and the activity modal all rendering as plain white/light-grey cards while the header and every other page around them stay dark.

---

**Title:** `IssueCertificate` page has no dark-mode styling at all
**Labels:** `bug` `frontend`
**Body:** `IssueCertificate.tsx` is a core workflow page that was never given `dark:` Tailwind variants: the main card, every label, every input, and both selects are plain light-theme classes. With the app's dark theme (the default per `ThemeContext.tsx`), this renders as a solid white card with unreadable light-on-light/dark-on-dark text and inputs that don't match the rest of the app.

---

**Title:** `VerifyCertificate`'s "Copy Link"/"Share" buttons can share a different certificate than the one on screen
**Labels:** `bug` `frontend`
**Body:** The results panel's "Copy Link" and "Share" handlers build the URL from the raw `serial` input state rather than from `verifiedSerial`, the value that actually produced the displayed result. Because the input stays editable after a successful verification, a user who types a different code into the box after verifying — without pressing Verify again — still sees the previous certificate's result on screen, but "Copy Link"/"Share" will generate and distribute a URL for whatever is currently typed, not what was verified.

---

**Title:** Verifier Dashboard's quick-verify panel always shows "Issued: Unknown"
**Labels:** `bug` `frontend`
**Body:** `dashboard/shared.tsx` declares `VerifierLookupResult.certificate.issuedDate`, and `VerifierDashboard.tsx` reads that field via `formatCertificateDate`. Every other consumer of the same verification response reads `issueDate`, not `issuedDate` — this is a typo in the type, and since the cast to `VerifierLookupResult` is unchecked, TypeScript never catches the mismatch. The "Issued" field in the Verifier Dashboard's inline lookup panel is therefore always `undefined` and renders "Unknown", even for a certificate the backend returned a perfectly valid issue date for.

---

**Title:** `IssuerProfile`'s "Last Login" stat renders "Invalid Date"
**Labels:** `bug` `frontend`
**Body:** `IssuerProfile.tsx` computes `stats.lastLogin = statsQuery.data?.lastLogin ?? ""` and renders it unconditionally with `new Date(stats.lastLogin).toLocaleDateString()`. Because the page's loading gate only waits on `profileQuery.isPending` (not `statsQuery`), the stats panel renders with the `""` default while `statsQuery` is still in flight, and `new Date("")` is an Invalid Date — the sidebar momentarily (or permanently, if the backend never populates `lastLogin`) shows the literal text "Invalid Date".

---

**Title:** `CertificatePublic` labels the public ID field "Serial" even though it isn't a certificate serial number
**Labels:** `bug` `frontend`
**Body:** `CertificatePublic.tsx` renders `<dt>Serial</dt>` / `<dd>{data.publicId}</dd>`. Per the component's own doc comment, `publicId` is a privacy-preserving share-page identifier, deliberately distinct from the certificate's real serial number or verification code. A recipient who copies it expecting to use it as their certificate's serial number on the Revoke or Verify pages will get a "not found" result.

---

**Title:** Verifier Dashboard still instructs users to verify "by serial number," which the backend doesn't support
**Labels:** `bug` `frontend`
**Body:** `VerifierDashboard.tsx` tells verifiers to "Enter a serial number, certificate ID, or hash to verify it here" and, in its checklist, to "Verify with a serial number or credential hash before sharing certificate details." This is the same confusion already fixed on `VerifyCertificate.tsx` in this pass, but that fix was never propagated to this dashboard's copy — a verifier following this page's own instructions and typing a certificate's serial number will still get a false "could not be verified."

---

**Title:** `CertificateTable`'s selection checkboxes have no accessible name and no indeterminate state
**Labels:** `bug` `frontend`
**Body:** The "select all" checkbox and every per-row checkbox in `CertificateTable.tsx` are bare `<input type="checkbox">` with no `aria-label`, associated `<label>`, or `title`. Additionally, `selectAll` is only ever `true`/`false`; when some but not all rows on the page are selected, the header checkbox renders fully unchecked (no `indeterminate` is ever set via a ref), visually implying nothing is selected even though the bulk-action buttons below are active for the partial selection.

---

**Title:** `ErrorBoundary`'s crash fallback hardcodes light-theme colors with no `dark:` variants
**Labels:** `bug` `frontend`
**Body:** `ErrorBoundary.tsx` renders its "Something went wrong" fallback with `text-red-600`, `text-gray-500`, and a `bg-blue-600` button, with no `dark:` counterparts and no background class on the wrapping div. A user in dark mode who hits any runtime error sees light-theme-only text colors rendered against whatever background the surrounding dark-mode chrome supplies, producing low-contrast or visually broken error messaging exactly when the user most needs a readable explanation.

---

**Title:** `NotificationDropdown`'s panel lacks focus trapping, Escape-to-close, and focus restoration
**Labels:** `bug` `frontend`
**Body:** `NotificationDropdown.tsx` renders its own `role="dialog"` panel as a plain `<div>` instead of using the shared `Modal` component, which every other dialog in the app correctly uses to trap Tab focus, close on Escape, and restore focus on close. This panel only closes on an outside `mousedown` — a keyboard-only user who opens it has no way to close it with Escape, focus is never moved into the panel on open, and Tab can escape the dialog into the rest of the page while it's still open.

---

**Title:** `Header`'s mobile navigation drawer has no Escape-key handling or focus trap
**Labels:** `bug` `frontend`
**Body:** `Header.tsx`'s mobile drawer is a hand-rolled overlay that locks body scroll and closes on a backdrop click, but registers no `keydown` listener for Escape and never moves focus into the drawer when it opens or traps Tab within it. A keyboard user who opens the mobile menu can Tab straight through the drawer's links into the page content behind the still-visible overlay, with no keyboard-only way to dismiss it.

---

**Title:** `ProtectedRoute`'s hardcoded `/verify` exemption is unreachable dead code
**Labels:** `tech-debt` `frontend`
**Body:** `ProtectedRoute.tsx` opens with a special case treating `/verify` as public, but `App.tsx` declares `/verify` (and related public routes) directly in the top-level `<Routes>`, never nested inside a `<ProtectedRoute>` element at all — `App.tsx`'s own comment confirms the exemption is actually enforced there. `ProtectedRoute` is therefore never rendered on `/verify` in the first place, making its special-case branch unreachable and a trap for a future maintainer who might wrongly believe this line is what keeps `/verify` public.

---

**Title:** `CertificateTable` pagination can read "Page 1 of 0," unlike the equivalent admin users table
**Labels:** `bug` `frontend`
**Body:** `CertificateTable.tsx` renders `Page {page} of {totalPages}` using `totalPages` straight from the query with no floor. When a filter combination matches zero certificates, `totalPages` is `0`, so the footer literally reads "Page 1 of 0." `UserManagement.tsx`, which otherwise mirrors this exact pagination pattern, guards against the same case with `Math.max(1, totalPages)` — `CertificateTable.tsx` is missing the equivalent guard.

---

**Title:** `IssuerProfile`'s "Generate new key" button is a non-functional placeholder
**Labels:** `tech-debt` `frontend`
**Body:** The Stellar Integration card in `IssuerProfile.tsx` renders a button next to the Stellar public-key field whose `onClick` is `() => alert("Key generation feature coming soon")`. It looks and behaves like a real control, styled identically to the rest of the form's interactive elements, but does nothing except pop a browser `alert()`, inconsistent with the rest of the app's toast/inline-message UI for not-yet-implemented actions.

---

**Title:** Bulk "Unfreeze" fires on any selection, regardless of certificate status
**Labels:** `enhancement` `frontend`
**Body:** In `CertificateTable.tsx`, the row-level unfreeze button is correctly hidden unless a certificate is frozen, but the toolbar's bulk "Unfreeze (N)" button is only disabled by an empty selection — it never checks that any selected certificate is actually frozen. Selecting a page of active certificates and clicking bulk "Unfreeze" dispatches one doomed mutation per certificate, surfacing only as a vague "Unfroze 0 of 5; 5 failed" instead of the button simply being disabled when the selection contains no frozen certificates.

---

**Title:** "Freeze Certificate" is allowed on expired certificates
**Labels:** `enhancement` `frontend`
**Body:** The per-row freeze button in `CertificateTable.tsx` is disabled only for already-frozen or revoked certificates, leaving expired certificates freezable. Freezing an already-expired credential is a semantically meaningless state, and the freeze confirmation modal gives the admin no indication the target certificate is expired.

---

**Title:** Google Fonts stylesheet is fetched from a third-party CDN on every QR modal open, duplicated across two components
**Labels:** `tech-debt` `frontend`
**Body:** `QRCodeModal.tsx` and `QRScannerModal.tsx` both independently inject a `<style>@import url("https://fonts.googleapis.com/...")</style>` every time either modal mounts. This makes an uncached, unconsented third-party network request merely from opening a certificate's QR code, will silently fail under any CSP restricting `style-src`/`font-src` to same-origin, and is pure duplication since both components already declare a monospace fallback font stack that is functionally indistinguishable in these mostly-SVG-icon modals.

---

**Title:** Dummy-data QR code placeholder embeds a literal, un-interpolated template string
**Labels:** `bug` `frontend`
**Body:** `getCertificateQR` in `frontend/src/api/endpoints.ts`, under `VITE_USE_DUMMY_DATA=true`, returns a hardcoded base64 data URI whose decoded SVG text reads `BI Code: ${certificateId}` verbatim — the placeholder was never actually interpolated and "QR" was mistyped as "BI". Anyone running the frontend against dummy-data dev mode and opening a certificate's QR code sees a grey placeholder literally reading that broken string.

---

**Title:** Admin user-status toggle switch has no accessible name or state
**Labels:** `bug` `frontend`
**Body:** `UserManagement.tsx`'s active/inactive toggle is a `<button>` styled as a switch with no `aria-label`, no `aria-pressed`/`role="switch"`, and no visible text — a screen reader announces only "button" with no indication of the user's current status or what activating it will do.

---

**Title:** `AdminUsers` wraps its lazy page in a second, redundant `ProtectedRoute`
**Labels:** `tech-debt` `frontend`
**Body:** `App.tsx` already nests `/admin/users` under a `<ProtectedRoute allowedRoles={[UserRole.ADMIN]}>`, so the role check has already run by the time `AdminUsers.tsx` renders. `AdminUsers.tsx` nonetheless wraps its own lazy-loaded component in a second, identical `<ProtectedRoute>`, duplicating the check for no functional benefit and making the authorization logic harder to audit.

---

**Title:** Audit-log CSV export bypasses the app's token-refresh handling
**Labels:** `bug` `tech-debt` `frontend`
**Body:** The CSV export handlers in `AdminAuditLogs.tsx` and `AdminAnalyticsDashboard.tsx` both attach a raw bearer token to a plain `fetch()` instead of going through the shared API client that has the 401-triggered silent-refresh path wired up. If the access token has expired at the moment "Export CSV" is clicked (plausible on a long-lived admin session), the export fails outright with a 401 surfaced as a generic error, with no refresh-and-retry, unlike every other data-fetching codepath in the app.

---

**Title:** `RevokeCertificate`'s "trivial reason" filter is trivially bypassed
**Labels:** `tech-debt` `frontend`
**Body:** `validateReason` in `RevokeCertificate.tsx` rejects a revocation reason only when the _entire_ trimmed, lower-cased string is an exact match for one of eight banned single words. Combined with separate length/word-count minimums, any reason that merely repeats or embeds a banned word (e.g. "This was simply a mistake") passes every check, defeating the stated purpose of requiring a meaningful, audit-worthy reason for a permanent, blockchain-recorded revocation.

---

**Title:** Toast notifications auto-dismiss after a fixed 5s with no pause-on-hover/focus
**Labels:** `enhancement` `frontend`
**Body:** `Toast.tsx`'s toast component starts a hardcoded 5-second dismiss timer on mount with no way to pause or extend it — hovering, focusing, or otherwise interacting with the toast does not reset the timer. Combined with `aria-live="polite"` on the container, a screen reader user still being announced the toast's content when the timer fires can have the element removed from the DOM mid-announcement or before they can act on it.

---

**Title:** `Login` page's "forgot password" prompt has no dark-mode text color
**Labels:** `bug` `frontend`
**Body:** Every other label and message on `Login.tsx` carries a matching `dark:` text-color variant, but the "forgot password" flow's instructional paragraph has no `dark:` variant at all. Against the page's dark card background, this renders as low-contrast mid-gray text, noticeably harder to read than every surrounding element on the same form.

---

**Title:** `findCertBySerialNumber` doesn't URL-encode the serial number, unlike its sibling `verifyCertificate`
**Labels:** `tech-debt` `frontend`
**Body:** In `frontend/src/api/endpoints.ts`, `verifyCertificate` builds its request with `encodeURIComponent`, but `findCertBySerialNumber` builds a structurally identical path-parameter URL with no encoding at all — an inconsistency that will resurface as a confusing one-endpoint-only bug if the serial-number format ever changes to include a character that needs percent-encoding.

---

**Title:** Copy-to-clipboard "Copied!" timers aren't cleared on unmount
**Labels:** `tech-debt` `frontend`
**Body:** `CopyableValue` in `AccessibilityHelpers.tsx`, and the equivalent handlers in `QRCodeModal.tsx` and `QRScannerModal.tsx`, each start a `setTimeout` to reset a "Copied!" label but never store or clear it in a cleanup function. If the containing modal is closed within that window, the pending timer still fires and calls `setState` on an unmounted component, producing React's unmounted-state-update warning and a minor, avoidable leak.

---

**Title:** `NotificationPreferences` error state has no retry action
**Labels:** `enhancement` `frontend`
**Body:** When its preferences query fails, `NotificationPreferences.tsx` renders a static error message with no button to retry the fetch — the user's only recourse is a full page reload. Every other query-backed panel added later in the app gives the user an explicit "Retry" button wired to `query.refetch()`; this page predates that pattern and was never brought in line with it.

---

## Smart Contracts (Soroban)

---

**Title:** A certificate transfer that reaches `Accepted` has no way back — no cancel, reject, or expiry — and permanently blocks all future transfers of that certificate
**Labels:** `bug` `contracts` `security`
**Body:** In `stellar-contracts/src/lib.rs`, `reject_transfer` and `cancel_transfer` both require `transfer.status == Pending` and panic otherwise, so once `accept_transfer` moves a transfer to `Accepted`, only `complete_transfer` (requiring the original owner's auth) can resolve it. `CertificateTransfer` also has no expiry field, unlike `PendingRequest`. If the original owner becomes unresponsive, loses their key, or refuses to call `complete_transfer`, the transfer sits in `Accepted` forever, and the "has open transfer" check means no new transfer for that certificate can ever be opened — it becomes permanently unmovable with no admin override and no timeout.

---

**Title:** `revoke_certificate`, `suspend_certificate`, `reinstate_certificate` and `update_certificate_metadata` don't check the issuer is still authorized, unlike `freeze_certificate`/`unfreeze_certificate`
**Labels:** `bug` `contracts` `security`
**Body:** `freeze_certificate`/`unfreeze_certificate` explicitly re-check that the issuer is still on the authorized-issuer list after `require_auth()`, with a comment stating a removed issuer "must not be able to freeze certificates they previously issued." `revoke_certificate`, `suspend_certificate`, `reinstate_certificate`, and `update_certificate_metadata` skip this check entirely. An admin calls `remove_issuer(bad_issuer)` to cut off a compromised or terminated issuer, but `bad_issuer` can still revoke, suspend, reinstate, or rewrite the metadata URI of every certificate they previously issued, because their signing key alone still satisfies `require_auth()`.

---

**Title:** `update_multisig_config` doesn't invalidate already-recorded approvals from signers who are removed from the signer set
**Labels:** `bug` `contracts` `security`
**Body:** `approve_request` reaches `Approved` purely on `request.approvals.len() >= config.threshold`, where `config` is re-read fresh but `request.approvals` is the raw list collected over the request's lifetime. `update_multisig_config` can change `signers`/`threshold` at any time without walking existing pending requests to drop stale approvals. A request can collect 2 of 3 required approvals under a 5-signer config; the admin then shrinks the signer set to 2 members and lowers the threshold to 2 — the stale approvals (possibly from addresses no longer even signers) still count, letting the request be approved and issued without any current signer having approved it.

---

**Title:** `AdminMultisigContract::execute_action`'s `UpdateConfig` branch doesn't invalidate stale approvals on other pending proposals either
**Labels:** `bug` `contracts` `security`
**Body:** Same class of bug as the certificate-contract multisig, in `admin_multisig.rs`. When `execute_action`'s `UpdateConfig` branch installs a new config, it never revisits other `Pending` proposals' approval lists to drop entries from signers who were just removed — a proposal one approval short under the old signer set can become executable after a config change, using approvals from addresses no longer authorized.

---

**Title:** `reissue_certificate` never checks that the original certificate is `Active` before reissuing it
**Labels:** `bug` `contracts`
**Body:** `reissue_certificate` validates the issuer is authorized and matches and that `new_id` doesn't already exist, but never checks `original_cert.status`. A `Suspended` or `Frozen` certificate can be "reissued" into a brand-new `Active` child certificate; the old certificate is then force-marked `Revoked` as a side effect, but the new, fully valid certificate has already been minted, fully bypassing the suspension/freeze that was supposed to make it untrusted.

---

**Title:** `MultisigCertificateContract::get_multisig_config` has no access control at all
**Labels:** `security` `contracts`
**Body:** In `multisig.rs`, `get_multisig_config` reads storage directly with no `caller` parameter and no `require_auth()` — unlike every other read in the same file, where `get_pending_request` was explicitly fixed to require a caller after previously being "world-readable." Any address can call this for any issuer and read that issuer's full signer address list and approval threshold.

---

**Title:** `AdminAction::Other` proposals can never execute — the deciding approval always reverts, permanently stranding the proposal
**Labels:** `bug` `contracts`
**Body:** `execute_action`'s match arm for `AdminAction::Other(_)` is `panic!("Unsupported action type")`. `approve_action` calls `execute_action` synchronously once the threshold is reached, in the same invocation that recorded the deciding approval. Since a Soroban panic reverts the entire invocation (including the just-written approval), the signer who casts the threshold-reaching vote on an `Other` proposal has their approval silently wiped, and the proposal is permanently stuck one approval short until it expires.

---

**Title:** `propose_action`/`propose_admin_action` never validates an `AdminAction::UpdateConfig` payload, so an invalid config also permanently strands the proposal
**Labels:** `bug` `contracts`
**Body:** The admin-multisig config validation (duplicate-signer/zero-threshold/oversized-set checks) is only called from `execute_action`'s `UpdateConfig` branch, not from `propose_action`. A proposer can submit an invalid config, and signers can approve it all the way to threshold — only for the deciding approval's call into `execute_action` to panic, which (per the same revert semantics above) wipes out that final approval and strands the proposal instead of rejecting the bad config up front at proposal time.

---

**Title:** CRL `revoke_certificate`/`revoke_certificate_mirrored` accept a `serial_number` parameter that is silently discarded
**Labels:** `bug` `contracts`
**Body:** In `crl.rs`, both public entry points take an optional serial number and pass it to `record_revocation`, whose matching parameter is prefixed `_` and never read, stored, or forwarded into `RevocationInfo`. Callers (including the certificate contract's own mirroring call) reasonably assume the serial number is recorded for CRL entries, but no on-chain record of it ever exists.

---

**Title:** `CRLContract::set_admin`'s doc comment promises "unrevocations," but no unrevoke entry point exists anywhere in the contract
**Labels:** `enhancement` `contracts`
**Body:** `crl.rs`'s `set_admin` is documented as authorizing "revocations/unrevocations," but no `unrevoke`/`restore`/`remove_revocation` function exists anywhere — `record_revocation` unconditionally panics if called twice for the same ID, and no code path removes a revocation entry. A revocation is permanent regardless of admin intent, contradicting the documented capability and leaving no remediation path for an erroneous or since-corrected revocation.

---

**Title:** Per-issuer/owner certificate and request index lists are unbounded single-value `Vec`s with no cap
**Labels:** `bug` `tech-debt` `contracts`
**Body:** The issuer/owner/signer index lists in `lib.rs` (`IssuerCertIds`, `OwnerCertIds`, `IssuerRequestIds`, `SignerRequestIds`, `CertificateTransfers`, `PendingTransfers`) each read the entire stored `Vec`, mutate it, and write the whole thing back on every single issuance, reissue, proposal, or transfer call, with no maximum size enforced anywhere. As a prolific issuer accumulates thousands of certificate IDs, eventually this will exceed Soroban's per-entry size limits and issuance/lookups for that issuer start failing outright with no recovery short of a data-migration redeploy.

---

**Title:** `CertificateContract::init_multisig_config` silently overwrites an existing issuer's multisig config, unlike the standalone `MultisigCertificateContract`
**Labels:** `bug` `tech-debt` `contracts`
**Body:** In `lib.rs`, `init_multisig_config` writes the config unconditionally with no existence check, while the standalone contract's counterpart in `multisig.rs` explicitly panics if a config already exists for that issuer. Because the two implementations diverge, an admin calling `init_multisig_config` a second time silently replaces the issuer's threshold/signers/admin instead of failing loudly the way the standalone contract does for the identical operation.

---

**Title:** The entire propose/approve/reject/cancel/paginate multisig-request flow is duplicated near-verbatim between `lib.rs` and `multisig.rs`
**Labels:** `tech-debt` `contracts`
**Body:** `propose_certificate`, `approve_request`, `reject_request`, `issue_approved_certificate`, `cancel_request`, pagination helpers, and expiry checks all exist as two independent, hand-copied implementations. The code's own comments document that this already caused real drift — one copy was missing a `require_auth()` the other always had, and `get_pending_request` was similarly "previously world-readable" in only one copy. Every future fix has to be applied twice, with no structural guard against the next divergence.

---

**Title:** `CertificateTransfer.transfer_fee` is captured and stored but never charged, escrowed, or transferred anywhere
**Labels:** `enhancement` `tech-debt` `contracts`
**Body:** `initiate_transfer` takes a `transfer_fee` argument and stores it on the transfer record, echoed back by `get_transfer`, but no function in the contract moves any token balance or enforces payment of this fee at any stage. A client integrating against this field for a "paid transfer" feature would silently get no payment enforcement at all — the field is purely decorative.

---

**Title:** `TransferHistoryEntry` is a dead public type — defined, re-exported, never constructed
**Labels:** `tech-debt` `contracts`
**Body:** `types.rs` defines and `lib.rs` re-exports `TransferHistoryEntry`, but no function anywhere in the crate ever constructs one (`get_transfer_history`/`get_transfer_history_public` return plain ID strings, not this struct). It is published WASM-spec surface area with no implementation behind it, misleading downstream SDK/client generators into expecting a richer history endpoint that doesn't exist.

---

**Title:** `set_crl_contract` can repoint the mirrored CRL at any time with no migration of previously recorded revocations
**Labels:** `bug` `enhancement` `contracts`
**Body:** `set_crl_contract` is a plain admin-gated setter with no guard against being called again after revocations have already been mirrored into the previous CRL contract. If the admin repoints the CRL address, every certificate revoked under the old CRL is absent from the new one — the new CRL will report those certificates as not revoked even though the certificate contract's own status correctly shows `Revoked`, with no bulk re-mirroring entry point to backfill it.

---

**Title:** `AdminProposalStatus::Rejected` is declared and documented but unreachable — there is no reject/veto entry point
**Labels:** `enhancement` `contracts`
**Body:** `admin_multisig.rs` defines `AdminProposalStatus::Rejected`, distinguished in its own doc comment from `Cancelled` as "reserved for a proposal voted down," but no function ever sets a proposal's status to `Rejected`. Signers have no way to record an explicit "no" vote; an unpopular proposal simply times out as `Expired`, indistinguishable in the audit trail from a proposal nobody got around to voting on.

---

**Title:** None of `CRLContract`, `MultisigCertificateContract`, or `AdminMultisigContract` has a circuit breaker, unlike `CertificateContract`
**Labels:** `enhancement` `contracts`
**Body:** `CertificateContract` has `pause`/`unpause`/`is_paused` guarding every state-mutating entry point. The CRL, standalone multisig, and admin-governance contracts have no equivalent mechanism — if a bug or compromised signer key is discovered in any of them, there is no admin kill-switch to halt further mutation while the issue is remediated.

---

**Title:** `CRLContract::CertContract` can only be set once, in `initialize` — there is no setter to repoint it afterward
**Labels:** `enhancement` `contracts`
**Body:** `initialize` writes the bound certificate-contract address once; `revoke_certificate`, `revoke_certificate_mirrored`, and `is_revocation_confirmed` all read it back with no corresponding setter anywhere in the file. If the bound certificate contract ever needs to be redeployed at a new address, the CRL permanently loses the ability to verify against the new instance, with no in-contract recovery path.

---

**Title:** `CertificateContract::get_multisig_config`'s "admin can also read" check is unreachable — the function has no separate `caller` parameter
**Labels:** `bug` `contracts`
**Body:** `get_multisig_config(env, issuer)` computes `caller_is_admin = issuer == admin` and skips `require_auth()` only in that case, but `issuer` is also the key used to select which config to load — there is no distinct `caller` argument, unlike `get_pending_request`/`get_transfer`. The comment claiming "only the issuer or the admin may read the config" is not actually implementable through this signature: the admin can only hit the bypass branch by passing their own address as `issuer`, which just looks up a config that almost always doesn't exist, rather than letting them view any other issuer's config as intended.

---

## Infrastructure / DevOps / CI / Docs

---

**Title:** README's documented install steps desync the npm-workspaces dependency tree, silently breaking `cross-env`/`jest` for anyone who follows them literally
**Labels:** `bug` `devops` `docs`
**Body:** Reproduced live. The repo's root `package.json` declares `"workspaces": ["frontend", "backend"]`, so a single `npm install`/`npm ci` run **from the repo root** correctly installs and hoists both workspaces' dependencies. `README.md`'s own "Getting Started" section instructs `npm install` at the root, immediately followed by `(cd backend && npm install)`. Running a plain `npm install`/`npm ci` from inside `backend/` desyncs the hoisted `cross-env`/`jest` binaries: `npm run test`/`npm run typecheck` then fail with `'cross-env' is not recognized`/`'tsc' is not recognized`, even though those same commands worked moments earlier from a correct root-level install. The same problem reproduces for `frontend/`.

---

**Title:** `frontend-prod`'s host port `8080:80` bypasses the reverse proxy's rate limiting and security headers entirely
**Labels:** `security` `devops`
**Body:** `docker-compose.yml`'s `frontend-prod` service publishes `"8080:80"` unconditionally whenever the `production` profile is active, at the same time `nginx` is published on `80:443`. All rate limiting and security headers (HSTS, CSP, X-Frame-Options, etc.) are only applied by the `nginx` service's config — `frontend-prod`'s own `nginx.conf` has none of it. Any client that hits the host on port 8080 directly gets the full app with zero rate limiting and zero security headers, completely undermining the reverse-proxy layer the compose file's own comment says is mandatory.

---

**Title:** `TRUST_PROXY` is never forwarded to the backend container, so client IPs are wrong behind the production nginx proxy
**Labels:** `security` `bug` `devops`
**Body:** `backend/src/main.ts` reads `TRUST_PROXY` to set Express's `trust proxy`, defaulting to `false` when unset, explicitly to stop IP spoofing. `backend/.env.example` documents setting it to `1` "behind nginx," but `docker-compose.yml`'s `backend.environment` block never forwards it at all. In the production profile, requests always pass through `nginx`, which sets `X-Forwarded-For` — but since `trust proxy` stays `false`, every IP recorded (rate limiting, audit logs, verification history) resolves to nginx's container IP, not the real client IP, breaking IP-based rate limiting and audit trails in exactly the deployment mode this variable exists for.

---

**Title:** Published `ghcr.io` frontend images are baked with `VITE_API_URL=http://localhost:3000/api/v1` and nothing documents it
**Labels:** `bug` `devops`
**Body:** `.github/workflows/release.yml` builds the frontend production image with a build arg defaulting to `http://localhost:3000/api/v1` unless a repository/environment Actions variable is configured — which isn't mentioned anywhere in `README.md`, `DOCKER_STARTUP_GUIDE.md`, or `CONTRIBUTING.md`. Since Vite bakes this value into the static bundle at build time, every published release image silently ships with the API URL hardcoded to localhost unless that variable has been set, and anyone who pulls the public image for their own deployment gets a UI that can never reach a real backend, with no indication why.

---

**Title:** `frontend/nginx.conf` actually proxies `/api/` to the backend, contradicting `docker-compose.yml`'s comment that it doesn't
**Labels:** `bug` `tech-debt` `devops`
**Body:** `docker-compose.yml`'s `frontend-prod` comment states its nginx.conf "intentionally has no /api/ proxy, so it MUST be reached through the reverse proxy." But `frontend/nginx.conf` contains a real `/api/` proxy block to the backend, added "so the SPA works standalone." The two files flatly disagree about the architecture — either the compose-file comment is stale, or the nginx.conf's proxy is unreachable dead code, either way a verified contradiction between documented and actual routing behavior.

---

**Title:** CSP's `script-src 'self' https:` allows script loading from any HTTPS origin, defeating much of its XSS protection
**Labels:** `security` `devops`
**Body:** `nginx/security-headers.conf` sets a CSP with `script-src 'self' https:` (and similarly permissive `style-src`/`connect-src`/`font-src`). The bare `https:` scheme source allows a script tag to load from any HTTPS host on the internet, not just the app's own domain — if an attacker can ever inject a script tag via a stored-XSS gap elsewhere, this CSP does nothing to stop it, since it has no origin allowlist, nonce, or hash.

---

**Title:** `docker-compose.yml` never forwards most env vars that `backend/.env.example` documents as configurable, so those features can't be used in the compose stack at all
**Labels:** `tech-debt` `enhancement` `devops`
**Body:** `backend/.env.example` documents email delivery, Bull Board dashboard credentials, audit retention, duplicate-detection tuning, `TRUST_PROXY`, Swagger toggle, JWT expiry, Stellar anchoring, Sentry, and DB TLS as real, actively-read configuration. None of these appear in `docker-compose.yml`'s backend environment block. Anyone deploying via the documented `docker compose up` path has no way to enable any of these features — they'd need to hand-edit `docker-compose.yml` itself, which isn't documented anywhere.

---

**Title:** `nginx.conf`'s ACME challenge location points at a webroot that is never mounted — HTTP-01 automation is dead config
**Labels:** `bug` `devops`
**Body:** `nginx/nginx.conf` defines a `/.well-known/acme-challenge/` location rooted at `/var/www/certbot` for Let's Encrypt HTTP-01 validation, but no compose file mounts that path and no `certbot` service exists anywhere. Any ACME challenge request 404s inside the container because the directory doesn't exist, so automated certificate issuance/renewal can never work as configured — `DOCKER_STARTUP_GUIDE.md`'s only SSL guidance confirms certs are expected to be supplied manually, making this ACME block pure dead config.

---

**Title:** `CORS_ORIGIN` is set by `docker-compose.yml` but never read anywhere in the backend
**Labels:** `tech-debt` `devops`
**Body:** `docker-compose.yml` and `.env.example` both document `CORS_ORIGIN` as part of "CORS Configuration," but `main.ts` only ever reads `ALLOWED_ORIGINS` to build the CORS allow-list. `CORS_ORIGIN` is pure dead configuration that gives operators the false impression that setting it controls anything.

---

**Title:** Prometheus alert rules have no Alertmanager wired up — alerts fire but are never routed anywhere
**Labels:** `bug` `devops` `enhancement`
**Body:** `monitoring/alert.rules.yml` defines five real alert rules, and `monitoring/prometheus.yml` loads the file, but there is no `alerting:` block configuring an Alertmanager target and no Alertmanager service exists in any compose file. Prometheus will evaluate the rules and show them as firing in its own web UI, but there is no mechanism (webhook, email, Slack, PagerDuty) to actually notify anyone — the alerting pipeline is a dead end past Prometheus's own UI.

---

**Title:** `monitoring/grafana/dashboards/backend-overview.json` is completely orphaned — no Grafana service exists anywhere
**Labels:** `tech-debt` `devops`
**Body:** A Grafana dashboard JSON ships in the repo, but no `grafana` service exists in any compose file, no provisioning wires it to a datasource, and no documentation explains how to view it. The `monitoring` profile only starts Prometheus — this dashboard file is unreachable dead weight as shipped.

---

**Title:** `DOCKER_STARTUP_GUIDE.md`'s "Required Environment Variables" list is stale and missing half of what `docker-compose.yml` actually requires
**Labels:** `bug` `docs` `devops`
**Body:** The guide's required-variables section lists only a handful of Stellar/JWT variables, but `docker-compose.yml` hard-fails at parse time (`${VAR:?}`) on several more (`POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`) that the guide never mentions in this section. An operator who follows it literally instead of the "copy .env.example" alternative mentioned later ends up with a `.env` that fails `docker compose up` with undocumented errors — the guide was clearly written before these mandatory guards were added and never updated.

---

**Title:** CI/CD workflow action versions are inconsistent across the three workflow files
**Labels:** `tech-debt` `devops`
**Body:** `.github/workflows/ci.yml` uses newer major versions of `actions/checkout`/`actions/setup-node` than `codeql.yml` and `release.yml` use for the same actions, with no technical reason for the split documented anywhere. This looks like one workflow having been bumped at some point while the other two were missed, leaving the release and security-scanning pipelines on older action versions with their own potentially-already-fixed bugs.

---

**Title:** `CONTRIBUTING.md` is a leftover AI-assistant chat transcript, not actual contributor documentation
**Labels:** `tech-debt` `docs`
**Body:** The file's content is scoped entirely to one specific past task, written in first person as a session log ("I created branch...", ending with "Tell me which you'd prefer and I'll proceed."). There is no general code style guide, PR conventions, issue template guidance, or branch naming policy — it reads as an unedited copy-paste of an AI coding assistant's own working notes rather than a document meant to onboard new contributors in general.

---

**Title:** `README.md`'s "Project Structure" section documents directories and files that don't exist in the repo
**Labels:** `docs` `tech-debt`
**Body:** The README's project-structure tree shows `shared/`, `docker/`, and `scripts/` directories (with specific named files inside each) plus several `docs/` subdirectories — none of which exist anywhere in the repository. This is stale documentation from an earlier (or aspirational) layout that was never reconciled with the actual repo structure, misleading anyone using the README as a map of the codebase.

---

**Title:** Root `package.json`'s `lint` script diverges from `lint:backend`/`lint:frontend` and from what CI actually runs
**Labels:** `tech-debt`
**Body:** The root `lint` script hardcodes a slightly different ESLint invocation than `backend/package.json`'s own `lint` script, which CI calls with an extra `--max-warnings 0` flag appended at the call site. There are now three different definitions of "lint the backend" that can silently diverge — a dev who runs `npm run lint:backend` locally and sees it pass can still fail CI if ESLint warnings are present, since the local script never enforces zero warnings on its own.

---

**Title:** Frontend has no `.env.example`, and `VITE_USE_DUMMY_DATA` isn't documented in the root `.env.example` either
**Labels:** `tech-debt` `enhancement` `devops`
**Body:** `frontend/src/api/endpoints.ts` reads `VITE_USE_DUMMY_DATA` in dozens of places to decide whether to serve hardcoded mock data (including accepting any known dummy email with a hardcoded literal password for login) instead of calling the real API. This flag is explained only in `CONTRIBUTING.md`'s narrow, task-specific notes; it has no entry in the root `.env.example`, and `frontend/` has no `.env.example` of its own at all, unlike `backend/.env.example` — there's no single source of truth listing every Vite-time flag the frontend actually honors.

---

**Title:** `docker-compose.dev.yml` hardcodes Postgres credentials independently of `.env`, risking drift from `docker-compose.yml`
**Labels:** `tech-debt` `devops`
**Body:** `docker-compose.dev.yml`'s own header comment claims its Postgres/Redis definitions are "intentionally identical" to `docker-compose.yml`'s "same credentials," so switching between the two dev paths "never creates a second copy of the data." In practice it hardcodes the Postgres username/password literally, while `docker-compose.yml` reads them from `.env`. If an operator changes the password in `.env` after ever having used the dev-compose path first, the two files no longer agree on credentials for the same container/volume, contradicting the comment's "never drifts" claim.
