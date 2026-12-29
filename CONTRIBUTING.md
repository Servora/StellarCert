# Contributing to StellarCert

Thank you for contributing to StellarCert. This guide explains how to set up the project, make changes, run validation, and submit a pull request.

## Before you start

- Check existing issues and pull requests to avoid duplicating work.
- Open an issue for substantial features or architectural changes before implementation.
- Keep pull requests focused on one issue or change.
- Do not commit secrets, private keys, credentials, or environment-specific configuration.

## Prerequisites

Install the tools needed for the area you plan to change:

- Node.js 26 for backend development and CI parity
- npm
- Docker with Docker Compose v2
- Rust and Cargo for Soroban contract work
- The optional Stellar CLI and Rust `wasm32v1-none` target for contract deployment/build workflows

Docker is required for the local Postgres and Redis dependencies.

## Local setup

From the repository root:

```bash
npm install
(cd backend && npm install)
cp .env.example .env
cp backend/.env.example backend/.env
npm run dev:deps
npm run dev
```

The development servers are available at:

- Frontend: `http://localhost:5173`
- Backend: `http://localhost:3000`
- Backend API: `http://localhost:3000/api/v1`

You can stop dependencies while retaining their Docker volumes with:

```bash
npm run dev:deps:down
```

To remove the development volumes and reset local data:

```bash
docker compose -f docker-compose.dev.yml down -v
```

`backend/.env.example` contains the supported local configuration. At minimum, configure `JWT_SECRET` and database settings. Storage is optional unless `STORAGE_REQUIRED=true`; use a separately provisioned S3-compatible service before enabling uploads.

## Project layout

- `frontend/` — React and Vite application
- `backend/` — NestJS API
- `stellar-contracts/` — Soroban smart contracts
- `docker-compose*.yml` — local and full-stack container configuration
- `.github/workflows/` — continuous integration and automation
- `docs/` — project documentation

## Making changes

Create a branch from the latest `main` or `develop` branch:

```bash
git switch main
git pull --ff-only
git switch -c <type>/<short-description>
```

Use a descriptive commit message that explains the change, for example:

```text
fix: validate issuer certificate expiry
```

If a change affects behavior or configuration, update the relevant documentation, examples, tests, or environment files in the same pull request.

## Validation

Run the checks that cover the files you changed before opening a pull request.

```bash
# Repository-wide lint, type checks, and tests
npm run ci:check

# Complete build, including Soroban contracts
npm run ci:build

# Dependency security audit
npm run security:audit
```

Component-specific commands are also available:

```bash
npm run lint:backend
npm run lint:frontend
npm run lint:contracts

npm run typecheck:backend
npm run typecheck:frontend

npm run test:backend
npm run test:frontend
npm run test:contracts

npm run build:backend
npm run build:frontend
npm run build:contracts
```

### Backend tests

```bash
cd backend
npm test
npm run test:cov
npm run test:e2e
```

Backend unit tests run under the package configuration in `backend/package.json`. End-to-end tests require Postgres and Redis; start the local dependencies from the repository root with `npm run dev:deps` before running them.

### Frontend tests

```bash
cd frontend
npm test
npm run test:e2e
npm run check:api-routes
npm run check:import-case
```

Playwright may require an installed browser:

```bash
cd frontend
npm run test:e2e:install
```

### Contract tests

```bash
npm run test:contracts
cd stellar-contracts
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

## Continuous integration

The main CI workflow runs for pushes to `main`, `develop`, and feature branches, and for pull requests. It validates merge markers, import casing, frontend and backend code, backend end-to-end tests and migrations, Docker builds, and dependency security.

Contract changes are covered by the contract workflow and Rust test, lint, format, and audit jobs. CI may run a component only when relevant files change.

Do not weaken a lint, test, type-check, or security rule to make a failing check pass unless the rule itself is explicitly and separately corrected.

## Pull request checklist

Before requesting review, confirm that:

- The change is scoped and easy to understand.
- Tests cover the new behavior or regression.
- Existing tests and the relevant linters pass locally.
- Documentation and environment examples are updated when needed.
- Database changes include appropriate TypeORM migrations.
- Frontend API paths remain aligned with backend routes.
- No credentials or private keys are included in the diff.
- The pull request describes the motivation, implementation, and any manual verification performed.

## Security

Report vulnerabilities privately to the maintainers instead of opening a public issue when the information could enable exploitation. Never include secrets in issues, logs, screenshots, or example commands.

Run `npm run security:audit` for dependency checks, and review CodeQL findings in GitHub if the repository reports security findings for a change.

## Documentation

Keep documentation accurate and close to the behavior it describes. Update `README.md` for setup or top-level usage changes and update component or module documentation for implementation-specific changes.
