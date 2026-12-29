# Contributing to StellarCert

Thank you for contributing to StellarCert. This guide explains how to report issues, set up the project, follow repository conventions, run validation, and submit a pull request.

## Before you start

- Check existing issues and pull requests to avoid duplicating work.
- Use the repository issue templates when opening an issue:
  - [Bug report](.github/ISSUE_TEMPLATE/bug.md) for reproducible defects (include OS, Node version, reproduction steps, and contract version if applicable).
  - [Enhancement request](.github/ISSUE_TEMPLATE/enhancement.md) for substantial features or architectural proposals before starting implementation.
- **Do not open public issues for security vulnerabilities.** Follow [.github/SECURITY.md](.github/SECURITY.md) to report vulnerabilities privately.
- Keep pull requests focused on one issue or change.
- Do not commit secrets, private keys, credentials, or environment-specific configuration.

## Prerequisites

Install the tools needed for the area you plan to change:

- Node.js 26 (used by Docker images and backend/e2e CI jobs; `frontend` and `security-audit` CI jobs currently run on Node.js 20)
- npm
- Docker with Docker Compose v2 (required for local Postgres and Redis dependencies)
- Rust and Cargo for Soroban contract work
- Stellar CLI (`25.2.0`) and the Rust `wasm32v1-none` target for contract build and deployment workflows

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
- `nginx/` — reverse proxy configuration
- `.github/` — workflows, templates, `CODEOWNERS`, and security policy
- `docs/` — project documentation

## Branching and commit conventions

### Branch naming

Create your branch from the latest `main` or `develop` branch:

```bash
git switch main
git pull --ff-only
git switch -c <type>/<short-description>
```

We recommend lowercase, hyphen-separated branch names in the form `<type>/<short-description>`. Only the `feature/` prefix has a technical effect: pushes to `feature/**` trigger the CI workflow directly, in addition to pull requests. The other prefixes are recommended conventions and are not enforced. Suggested types:

- `feature/<short-description>`
- `fix/<short-description>`
- `docs/<short-description>`
- `refactor/<short-description>`
- `chore/<short-description>`

### Commit messages

We recommend concise, descriptive commit messages in `<type>: <summary>` (or `<type>(<scope>): <summary>`) form, matching most of the existing history. This format is not enforced by tooling. For example:

```text
fix: validate issuer certificate expiry
```

If a change affects behavior or configuration, update the relevant documentation, examples, tests, or environment files in the same pull request.

## Code style and conventions

### Formatting and pre-commit hooks

- **Prettier**: Root `package.json` defines `npm run format` (`prettier --write "**/*.{ts,tsx,js,jsx,json,md}"`).
- **Pre-commit hook**: Husky (`.husky/pre-commit`) runs `npx lint-staged`, which runs ESLint + Prettier on staged `backend/` and `frontend/` JS/TS files and Prettier on staged `*.json` and `*.md` files.
- **Line endings**: `.gitattributes` enforces LF line endings for shell scripts and entrypoints (`*.sh`); preserve LF endings and executable permissions when editing scripts.

### Backend (NestJS / TypeScript)

- ESLint is configured in `backend/eslint.config.mjs` (`@eslint/js`, `typescript-eslint`, and `eslint-plugin-prettier/recommended`).
- TypeScript compiler settings in `backend/tsconfig.json` enforce `strictNullChecks` and `forceConsistentCasingInFileNames`.
- CI runs ESLint with `--max-warnings 0`; resolve new warnings rather than suppressing them.
- Database schema changes must include reversible TypeORM migrations (`down()` implemented cleanly) under `backend/src/database/migrations/`.

### Frontend (React / Vite / TypeScript)

- ESLint 9 flat config is defined in `frontend/eslint.config.js` (`@eslint/js`, `typescript-eslint`, `eslint-plugin-react`, `eslint-plugin-react-hooks`).
- Unused variables are disallowed by `@typescript-eslint/no-unused-vars` unless prefixed with `_`.
- Keep relative import paths exact in casing (`npm run check:import-case`) so Linux CI and Docker builds do not fail on case-sensitive filesystems.
- Keep API client paths in `frontend/src/api/endpoints.ts` aligned with NestJS backend routes (`npm run check:api-routes`).

### Soroban smart contracts (Rust)

- Format code with `cargo fmt` (checked in CI via `cargo fmt --check`).
- Keep code warning-free under `cargo clippy` (`cargo clippy --all-targets -- -D warnings -A deprecated` in CI, or `npm run lint:contracts`).
- All four contracts (`certificate`, `multisig`, `crl`, `admin-multisig`) live in the `stellar-contracts/` crate behind mutually exclusive Cargo feature flags for WASM builds; use `./build-contracts.sh` (or `npm run build:contracts`) to produce all WASM artifacts.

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

### Backend tests and migrations

```bash
cd backend
npm test
npm run test:cov
npm run test:e2e
```

Backend unit tests run under the package configuration in `backend/package.json`. End-to-end tests require Postgres and Redis; start the local dependencies from the repository root with `npm run dev:deps` before running them.

To verify TypeORM migrations against a compiled build (matching CI):

```bash
cd backend
npm run build
npx typeorm migration:run -t each -d dist/database/data-source.js
npx typeorm migration:revert -t each -d dist/database/data-source.js
npx typeorm migration:run -t each -d dist/database/data-source.js
```

### Frontend tests and static checks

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

To run the full cross-stack Playwright smoke suite against Docker Compose from the repository root:

```bash
npm run test:e2e:stack
```

### Contract tests

```bash
npm run test:contracts
cd stellar-contracts
cargo fmt --check
cargo clippy --all-targets -- -D warnings -A deprecated
```

## Continuous integration

The main CI workflow (`.github/workflows/ci.yml`) runs for pushes to `main`, `develop`, and `feature/**`, and for all pull requests. It validates merge conflict markers, import casing, frontend and backend code, backend end-to-end tests and migrations, Docker builds, Nginx config, cross-stack Playwright smoke tests, dependency security, and Soroban contracts (using path filtering so unaffected components are skipped).

See [.github/README.md](.github/README.md) for a full breakdown of CI, CodeQL, and Release workflows.

Do not weaken a lint, test, type-check, or security rule to make a failing check pass unless the rule itself is explicitly and separately corrected.

## Pull request conventions

- Complete the sections in [.github/pull_request_template.md](.github/pull_request_template.md) (`What changed` and `Verification`) and describe the motivation, implementation, and any manual verification performed.
- Review requests are automatically assigned via [.github/CODEOWNERS](.github/CODEOWNERS) based on the directories you modify (`/backend/`, `/frontend/`, `/stellar-contracts/`, `/.github/`).
- Confirm before requesting review that:
  - The change is scoped and easy to understand.
  - Tests cover the new behavior or regression.
  - Existing tests, formatting, and the relevant linters pass locally.
  - Documentation and environment examples are updated when needed.
  - Database changes include reversible TypeORM migrations.
  - Frontend API paths remain aligned with backend routes.
  - No credentials or private keys are included in the diff.

## Security

Report vulnerabilities privately to the maintainers instead of opening a public issue when the information could enable exploitation. See [.github/SECURITY.md](.github/SECURITY.md) for contact details and disclosure timelines. Never include secrets in issues, logs, screenshots, or example commands.

Run `npm run security:audit` for dependency checks, and review CodeQL findings in GitHub if the repository reports security findings for a change.

## Documentation

Keep documentation accurate and close to the behavior it describes. Update `README.md` for setup or top-level usage changes, `.github/README.md` when workflows or repository automation change, and component or module documentation for implementation-specific changes.
