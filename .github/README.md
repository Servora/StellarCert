# GitHub Automation and Workflows

This directory holds the repository's GitHub Actions workflows, Dependabot configuration, issue and pull request templates, `CODEOWNERS`, and security policy.

## Workflows Overview

### 1. CI (`.github/workflows/ci.yml`)

Runs on every `push` to `main`, `develop`, and `feature/**`, and on all `pull_request` events (with `cancel-in-progress: true` per workflow and ref).

#### Always-Run Checks

- **`changes`**: Uses `dorny/paths-filter@v3` to detect changes under `frontend/**`, `backend/**`, `stellar-contracts/**`, and Docker/Nginx files (`backend/Dockerfile`, `frontend/Dockerfile`, `docker-compose.yml`, `nginx/**`).
- **`conflict-markers`**: Scans non-Markdown files with `git grep` for leftover merge conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`, `|||||||`).
- **`security-audit`**: Runs `npm run security:audit` on Node.js 20 (`npm audit --audit-level=high` in the repo root, `backend/`, and `frontend/`).
- **`import-case`**: Runs `node frontend/scripts/check-import-case.mjs` (dependency-free) to verify relative import casing against the filesystem for Linux compatibility.

#### Path-Filtered Jobs

- **`frontend`** (when `frontend/**` changes): On Node.js 20, runs `npm ci`, `npm run lint`, `npm run typecheck`, `npm run check:api-routes`, `npm test` (`vitest run`), and `npm run build` in `frontend/`.
- **`backend`** (when `backend/**` changes): On Node.js 26 (required for Jest `require(esm)` with NestJS v12), runs `npm ci`, `npm run lint -- --max-warnings 0`, `npm run typecheck`, `npm run build`, and `npm run test:cov -- --ci` in `backend/`.
- **`backend-e2e`** (when `backend/**` changes): On Node.js 26 with `postgres:15.19-alpine` and `redis:7.4.11-alpine` service containers and `TYPEORM_SYNCHRONIZE=true`, runs `npm run test:e2e -- --ci --runInBand --forceExit` in `backend/`.
- **`backend-migrations`** (when `backend/**` changes): On Node.js 26 with `postgres:15.19-alpine` and `TYPEORM_SYNCHRONIZE=false`, builds `backend/` and replays `migration:run`, `migration:revert`, and `migration:run` against `dist/database/data-source.js` (per-migration transaction mode `-t each`).
- **`docker`** (when Docker/Nginx, `frontend/**`, or `backend/**` changes): Builds `backend` (`production`), `frontend` (`development`), and `frontend` (`production`) images; validates `nginx/nginx.conf` using `nginx:alpine nginx -t` with a temporary self-signed certificate; copies `.env.example` to `.env`; starts `docker compose up -d --build`; waits for the backend container healthcheck; and tears down with `docker compose down -v`.
- **`e2e-smoke`** (when `backend/**`, `frontend/**`, or Docker/Nginx files change): On Node.js 26, installs Playwright Chromium (`npx playwright install --with-deps chromium`), starts the full stack (`cp .env.example .env && docker compose up -d --build --wait`), and runs `npx playwright test --project=cross-stack-smoke` in `frontend/`. On failure, uploads `playwright-report` and `compose-logs` artifacts (7-day retention).
- **`contracts`** (when `stellar-contracts/**` changes): Installs stable Rust with `rustfmt`, `clippy`, and `wasm32v1-none`, plus the prebuilt `stellar-cli` v25.2.0 binary, then runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings -A deprecated`, `./build-contracts.sh`, and `cargo test` in `stellar-contracts/`.

### 2. CodeQL (`.github/workflows/codeql.yml`)

Runs static security analysis with `queries: security-extended` for `javascript-typescript` and `rust` (`build-mode: none`) and uploads SARIF findings to GitHub Security.

- **Triggers**: `push` and `pull_request` targeting `main`, plus a weekly Monday schedule (`23 3 * * 1` UTC).

### 3. Release (`.github/workflows/release.yml`)

Publishes production container images to GitHub Container Registry (`ghcr.io`) and creates GitHub Releases for version tags.

- **Triggers**: `push` to `main`, tags matching `v*.*.*`, and manual `workflow_dispatch`.
- **`build-and-push`**: Authenticates to `ghcr.io` with `GITHUB_TOKEN`, builds and pushes `ghcr.io/<owner>/<repo>/backend` and `ghcr.io/<owner>/<repo>/frontend` (`production` Dockerfile targets). Uses repository variable `vars.VITE_API_URL` (defaulting to `http://localhost:3000/api/v1`) when building the frontend image. Tags images with `<version>` (`main-<short-sha>` or tag name), `<short-sha>`, and `main` (on branch pushes) or `latest` (on tags).
- **`github-release`**: Runs only for `refs/tags/v*` after `build-and-push` succeeds, creating a GitHub Release with `gh release create --generate-notes --verify-tag`.

> **Note on Soroban contract deployment:** Soroban contracts are not deployed automatically by GitHub Actions. Deploy manually from the repository root with `./deploy-contracts.sh` (see the root `README.md`).

## Dependabot (`.github/dependabot.yml`)

Configured for weekly update PRs across:

- `npm` at `/` (minor and patch updates grouped)
- `cargo` at `/stellar-contracts`
- `github-actions` at `/`
- `docker` at `/backend` and `/frontend`

## Templates, Ownership, and Security

- `CODEOWNERS`: Routes reviews for `/backend/`, `/frontend/`, `/stellar-contracts/`, and `/.github/`.
- `ISSUE_TEMPLATE/bug.md` and `ISSUE_TEMPLATE/enhancement.md`: Structured templates for bug reports and feature proposals.
- `pull_request_template.md`: Summary and verification checklist for pull requests.
- `SECURITY.md`: Private vulnerability disclosure policy (`security@servora.dev` or private GitHub Security Advisories).

## Local Parity and Troubleshooting

### Running CI Checks Locally

```bash
# Lint, typecheck, and unit tests for backend and frontend
npm run ci:check

# Build backend, frontend, and Soroban contracts
npm run ci:build

# Dependency audit across root, backend, and frontend
npm run security:audit

# Contract checks
npm run lint:contracts
npm run test:contracts
npm run build:contracts

# Full-stack Playwright smoke tests (requires Docker)
npm run test:e2e:stack
```

### Common CI Failures

- **`import-case` fails**: Fix the casing of relative imports under `frontend/src/` locally; verify with `cd frontend && npm run check:import-case`.
- **`check:api-routes` fails**: Update `frontend/src/api/endpoints.ts` or backend controller paths so frontend requests match backend routes; verify with `cd frontend && npm run check:api-routes`.
- **`backend` or `backend-e2e` fails locally**: Ensure Node.js 26 is active and start Postgres/Redis with `npm run dev:deps` before running `cd backend && npm run test:e2e`.
- **`backend-migrations` fails**: Build `backend/` (`npm run build:backend`) and verify both `migration:run` and `migration:revert` succeed cleanly.
- **`contracts` fails**: Run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings -A deprecated`, and `cargo test` inside `stellar-contracts/`.
- **`e2e-smoke` fails**: Download the `playwright-report` and `compose-logs` artifacts attached to the failed workflow run (retained for 7 days).
