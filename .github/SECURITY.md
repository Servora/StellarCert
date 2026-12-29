# Security Policy

## Scope

This policy covers the StellarCert repository, including:

- **Backend API** – JWT authentication, webhook signing, issuer key management
- **Frontend** – session handling, certificate verification UI
- **Stellar / Soroban smart contracts** – on-chain certificate issuance, revocation, and multi-signature logic

Out of scope: third-party dependencies (report those upstream — see [Dependency audit waivers](#dependency-audit-waivers) for advisories we have already triaged), Stellar network infrastructure, and test/demo deployments that hold no real keys or certificates.

## Supported versions

| Component              | Supported                            |
| ---------------------- | ------------------------------------ |
| `main` branch (latest) | ✅                                   |
| Older branches / tags  | ❌ — please upgrade before reporting |

## Reporting a vulnerability

**Do not open a public GitHub issue for security vulnerabilities.** A public issue exposes the flaw before a fix is available.

Instead, send a report to:

> **security@servora.dev**

Include as much of the following as you can:

- A description of the vulnerability and its potential impact
- Affected component(s) and version/commit
- Step-by-step reproduction instructions or a proof-of-concept
- Any suggested mitigations

You may encrypt the report with our PGP key if you prefer — post a comment on the [SECURITY advisory](../../security/advisories) asking us to share the key, and we will respond via that thread.

Alternatively, you can open a [private GitHub Security Advisory](../../security/advisories/new) directly in this repository. GitHub keeps it confidential until we publish a fix.

## Response timeline

| Milestone                                   | Target                                          |
| ------------------------------------------- | ----------------------------------------------- |
| Acknowledge receipt                         | 2 business days                                 |
| Initial severity assessment                 | 5 business days                                 |
| Status update (fix in progress or declined) | 10 business days                                |
| Patch and coordinated disclosure            | Depends on severity; we aim for 90 days maximum |

We will keep you informed at each stage and will not publish a fix without notifying you first.

## Disclosure policy

We follow [coordinated vulnerability disclosure](https://en.wikipedia.org/wiki/Coordinated_vulnerability_disclosure). Once a fix is released we will:

1. Publish a GitHub Security Advisory crediting the reporter (unless you prefer to stay anonymous).
2. Tag a new release and update the changelog with a security notice.
3. Post a brief public disclosure describing the issue and the fix.

## Priority issues for this project

Given that StellarCert manages Stellar secret keys, signs JWTs and webhook payloads, and records certificates on-chain, we treat the following as **critical** and will respond as fast as possible:

- Exposure or extraction of Stellar secret keys or JWT signing secrets
- Bypass of issuer authorization (minting certificates without permission)
- Forgery or undetected revocation of on-chain certificates
- Authentication or authorization bypasses in the backend API
- Supply-chain attacks against the smart contract build or deployment pipeline

## Dependency audit waivers

`npm run security:audit` runs `npm audit --audit-level=high` across the root, backend, and frontend packages and fails CI on any high or critical advisory. When a high-severity advisory exists only in a transitive dependency and no fixed version is published yet, blocking every PR until upstream ships a patch is not acceptable.

Such advisories may be temporarily waived by adding an entry to the audit allowlist file (`.audit-ci.json` / `audit-ci` config at the repo root, consumed by the `security-audit` CI job). A waiver entry must record:

- The advisory identifier (GHSA or CVE) and the affected package path
- The reason the advisory is accepted (e.g. not reachable in our usage, no fix available upstream)
- The date the waiver was approved and the reviewer
- A review-by date, after which the waiver must be re-evaluated

Waivers are for **acknowledged, accepted-risk** advisories only. They are not a way to silence new findings: any advisory not present in the allowlist still fails the job, and the allowlist itself is reviewed as part of the security audit process. Waivers should be removed as soon as an upstream fix is available.

If you believe a waived advisory is actually exploitable in StellarCert, report it through the channels above rather than relying on the allowlist.

## Safe harbor

We will not pursue legal action against researchers who discover and report vulnerabilities in good faith under this policy, provided they do not exploit the vulnerability beyond what is necessary to demonstrate it and do not access, modify, or delete data belonging to others.
