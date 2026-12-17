# StellarCert Issue Tracker

This tracker was regenerated from a full end-to-end pass on `main` on
2026-12-17: `git pull`, a clean `docker compose up` of the whole stack, the
full backend (Jest) and frontend (Vitest) suites run from a clean workspace
install, and a live browser + API walkthrough (register → verify email →
log in → issue a certificate → view it in the wallet → verify it publicly →
revoke it → confirm the wallet and public-verify pages both reflect the
revocation). Earlier entries in this file have been superseded and are not
re-listed; three real bugs found during this pass were fixed directly (see
below), the rest are logged here for follow-up.

**Test results at the end of this pass:** backend 85/85 suites, 752/752
tests passing; frontend 27/27 suites, 197/197 tests passing; lint and
typecheck clean on both.

---

## Fixed in this pass

---

**Title:** `GET /certificates/me` returned raw entities, bypassing `CertificateMapper` — every recipient's wallet showed "Invalid Date"
**Labels:** `bug` `backend` `frontend` — **fixed**
**Body:** Reproduced live: after issuing a certificate to a fresh recipient account and opening `/wallet`, the certificate card showed "Invalid Date" instead of the issue date. Root cause: `CertificateController.getMyCertificates` (`GET /certificates/me`, the endpoint the wallet page calls) returned `certificateService.findForRecipient(...)` directly — the raw TypeORM `Certificate[]` entities — instead of passing each one through `CertificateMapper.toResponse()`, the way every other list endpoint in this controller already does (see `findAll`, `getUserCertificates`). The mapper is what adds the `issueDate`/`expiryDate` ISO-string aliases the frontend's `Certificate` type and every consumer (`CertificateWallet.tsx`, `CertificateTable.tsx`, `VerifyCertificate.tsx`, etc.) actually reads — raw entities only have `issuedAt`/`expiresAt` (`Date` objects), so `new Date(cert.issueDate)` evaluated to `new Date(undefined)`. **Fixed** in `certificate.controller.ts` by mapping each result through `this.mapper.toResponse(c)` before returning, matching the existing pattern; updated `certificate.controller.spec.ts` accordingly. Verified live post-fix: the wallet now shows the correct issue date.

---

**Title:** "Verify Certificate" page is labeled/placeholder'd as a serial-number lookup, but only the verification code actually works
**Labels:** `bug` `frontend` — **fixed**
**Body:** Reproduced live: entering a certificate's real serial number (e.g. `CERT-2026-V491X7QN`, the value shown everywhere else in the app as "Certificate Number") into the `/verify` page's "Certificate Serial Number" field — whose placeholder is a UUID-shaped example — returns "Verification Failed: Certificate not found". The backend's `GET /certificates/verify/:code` endpoint (confirmed by reading `certificate.controller.ts`) only ever looks up by `verificationCode`, a separate short alphanumeric value (e.g. `KWZ2UY33`); it has no serial-number or ID lookup path at all. A user who copies the serial number shown on their own wallet/certificate card gets a false "not found" with no indication they used the wrong field. **Fixed** by correcting the label, `aria-label`, placeholder, and helper copy in `VerifyCertificate.tsx` to say "Certificate Verification Code" / `KWZ2UY33` instead of "Certificate Serial Number" / a UUID example (the internal `serial` variable name and `?serial=` URL parameter were left alone, since they're not user-facing and renaming them would churn existing share links for no benefit). Updated the matching label assertions in `VerifyCertificate.test.tsx`.

---

**Title:** `AccountSecurity` (`/security`) page ignores dark mode entirely
**Labels:** `bug` `frontend` — **fixed**
**Body:** Reproduced live: every other page in the app (header, dashboard, wallet, verify) renders in the app's dark theme, but `/security` rendered as a plain white card with dark gray text regardless of the theme toggle. Root cause: `AccountSecurity.tsx` was written with no `dark:` Tailwind variants at all (`bg-white`, `border-slate-200`, `text-slate-900/600/800`, etc. unconditionally), unlike every other page in the codebase. **Fixed** by adding the matching `dark:` variants throughout the component (card background, borders, all text colors, the "this device" badge, dividers, and the revoke-button hover state), consistent with the pattern used elsewhere (e.g. `Dashboard.tsx`, `CertificateWallet.tsx`). Verified live post-fix in both themes.

---

## Backend

---

**Title:** `Certificate.verificationCount`/`verificationHistory` are permanently stuck at zero — `addVerificationRecord()` is dead code
**Labels:** `bug` `backend`
**Body:** Reproduced live: verified the same certificate three times (twice through the UI, once via a direct API call to `GET /certificates/verify/:code`), then re-fetched it via `/certificates/me` — `verificationCount` was still `0`. `certificate.entity.ts` defines `addVerificationRecord(verifiedBy, ipAddress, userAgent)`, which both appends to `verificationHistory` and increments `verificationCount`, but grepping the whole backend (`grep -rn "addVerificationRecord" src`) shows **no caller anywhere** — it's unreachable. `CertificateService.verifyCertificate` records the verification only in a separate `verifications` table (via `verificationRepository.save(...)`) and never touches the certificate row itself. The confusing part: the issuer-facing Profile page's "Issuer Statistics" panel shows a correct, non-zero "Total Verifications" count, because that stat is computed from the `verifications` table directly — so the app has two different, inconsistent notions of "how many times has this certificate been verified," and the one surfaced per-certificate (in the wallet, in `VerificationResultDto.certificate.verificationCount`, in `CertificateSummaryDto`) is always wrong. Either call `addVerificationRecord` (and save the certificate) from `verifyCertificate`, or remove the column/field and have every consumer read from the `verifications` table the way the stats panel already does.

---

**Title:** ReDoS-guard test (`safe-pattern.util.spec.ts`) is flaky under CPU load because of a fixed 100ms wall-clock timeout
**Labels:** `bug` `backend` `tests`
**Body:** Reproduced live: running the full backend suite with coverage (`npm run test:cov -- --ci`) while the host was also busy with other background work (parallel `npm ci` installs, a Docker build) failed two tests — `safe-pattern.util.spec.ts`'s "returns the match result for ordinary patterns" and the `metadata-schema.service.spec.ts` test that depends on it — both with `PatternTimeoutError: Pattern evaluation exceeded 100ms` on a deliberately ordinary, non-malicious pattern. Re-running just those two spec files in isolation (no concurrent load) passed cleanly every time. Root cause: `PATTERN_TEST_TIMEOUT_MS = 100` in `safe-pattern.util.ts` is a fixed wall-clock budget enforced via a `vm` script timeout, with no slack for system load — under coverage instrumentation (which is itself one more layer of overhead on every executed line) plus host contention, an entirely ordinary regex match can legitimately take longer than 100ms of wall-clock time without doing anything pathological. This is not just a test-flakiness issue: the same fixed 100ms budget gates real production requests (`MetadataSchemaService.validateAgainstSchema`), so a sufficiently loaded production instance could start rejecting legitimate user input as a false-positive "pattern timeout" under ordinary traffic spikes, not just adversarial ones. Consider measuring CPU time instead of wall-clock time where possible, or giving the budget enough headroom (and/or retrying once) before concluding a pattern is pathological.

---

## Documentation / DX

---

**Title:** README's documented install steps desync the npm-workspaces dependency tree, silently breaking `cross-env`/`jest` for anyone who follows them literally
**Labels:** `bug` `devops` `docs`
**Body:** Reproduced live. The repo's root `package.json` declares `"workspaces": ["frontend", "backend"]`, so a single `npm install`/`npm ci` run **from the repo root** correctly installs and hoists both workspaces' dependencies — including `backend`'s `cross-env` and `jest`, which its own npm scripts (`test`, `test:cov`, etc.) call bare, relying on Node's normal upward `node_modules` resolution to find them hoisted at the root. However, `README.md`'s own "Getting Started" section (line 9-13) instructs: `npm install` at the root, immediately followed by `(cd backend && npm install)`, with a comment claiming the root install "does NOT populate backend/node_modules." That comment is accurate as far as it goes (there genuinely is no `backend/node_modules` directory after a root install — the packages live hoisted in the root `node_modules` instead), but it reads as an instruction to install backend's dependencies again, separately, from inside `backend/`. Doing exactly that — a plain `npm install`/`npm ci` run from inside `backend/` rather than from the root — creates a non-workspaces-aware install that does not reliably keep the root's hoisted `cross-env`/`jest` binaries in sync; running `npm run test` or `npm run typecheck` from `backend/` afterward failed with `'cross-env' is not recognized as an internal or external command` and `'tsc' is not recognized`, even though those same commands had worked moments earlier from a correct root-level install. The same problem reproduces for `frontend/`. The fix is a documentation fix: drop step 2's `(cd backend && npm install)` entirely (it's redundant once workspaces are hoisting correctly from the root) or, if a reason exists to keep it, add an explicit warning that it must never be run as a bare `npm install`/`npm ci` and should instead use `npm install --workspace=backend` from the root so the lockfile and hoisting stay consistent.
