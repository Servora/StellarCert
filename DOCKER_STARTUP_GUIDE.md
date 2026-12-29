# StellarCert Docker Startup Guide

## Quick Start

To start the entire StellarCert application using Docker Compose:

```bash
# Start all services in development mode
docker-compose up --build

# Start services in detached mode (run in background)
docker-compose up -d --build

# View logs
docker-compose logs -f

# Stop all services
docker-compose down

# Stop and remove volumes (clean restart)
docker-compose down -v
```

## Service URLs

Once all services are running, you can access:

- **Frontend**: http://localhost:5173
- **Backend API**: http://localhost:3000
- **Health Check**: http://localhost:3000/api/v1/health
- **Metrics**: http://localhost:3000/api/v1/metrics (if enabled)

## Optional Services

### Production Mode (with Nginx)

```bash
# Start with Nginx reverse proxy
docker-compose --profile production up --build
```

### Monitoring (with Prometheus)

```bash
# Start with Prometheus monitoring
docker-compose --profile monitoring up --build
```

### Production + Monitoring

```bash
# Start with both Nginx and Prometheus
docker-compose --profile production --profile monitoring up --build
```

## Environment Configuration

`docker-compose.yml` reads its configuration from a `.env` file in the project root. Variables declared with `${VAR:?}` in that file are **mandatory**: `docker compose` fails at parse time if any of them is missing or empty. The root `.env.example` is the template for the compose stack — all variables documented in `backend/.env.example` are forwarded to the backend container, so optional features can be configured in `.env` without editing `docker-compose.yml`.

### Required Environment Variables

Required values are marked with `${VAR:?}` in `docker-compose.yml` and fail
fast when missing, including the Postgres/Redis credentials, the Stellar issuer
keys, and all three JWT secrets (`JWT_SECRET`, `JWT_ACCESS_SECRET`,
`JWT_REFRESH_SECRET`).

```bash
# PostgreSQL Configuration
# Used by the postgres service and by the backend (DB_NAME/DB_USERNAME/DB_PASSWORD).
POSTGRES_DB=stellarwave
POSTGRES_USER=stellarwave_user
POSTGRES_PASSWORD=stellarwave_password

# Redis Configuration
# Redis runs with --requirepass, so a non-empty password is mandatory.
REDIS_PASSWORD=stellarwave_redis_password

# Stellar Configuration
# Must be valid Stellar keys (the SDK validates their checksums). See
# .env.example for throwaway testnet keys or generate your own pair.
STELLAR_ISSUER_SECRET_KEY=your_stellar_secret_key_here
STELLAR_ISSUER_PUBLIC_KEY=your_stellar_public_key_here

# JWT Configuration
# All three secrets are required in production and must each be at least
# 32 characters long.
JWT_SECRET=your_jwt_secret_key_at_least_32_chars
JWT_ACCESS_SECRET=your_jwt_access_secret_at_least_32_chars
JWT_REFRESH_SECRET=your_jwt_refresh_secret_at_least_32_chars
```

| Variable                    | Used by               | Notes                                                                                        |
| --------------------------- | --------------------- | -------------------------------------------------------------------------------------------- |
| `POSTGRES_DB`               | `postgres`, `backend` | Database name created by the container. Must be non-empty.                                   |
| `POSTGRES_USER`             | `postgres`, `backend` | Database user created by the container. Must be non-empty.                                   |
| `POSTGRES_PASSWORD`         | `postgres`, `backend` | Password for `POSTGRES_USER`. Must be non-empty.                                             |
| `REDIS_PASSWORD`            | `redis`, `backend`    | Password passed to Redis via `--requirepass` and embedded in `REDIS_URL`. Must be non-empty. |
| `STELLAR_ISSUER_SECRET_KEY` | `backend`             | Issuer secret key; must be a valid Stellar key.                                              |
| `STELLAR_ISSUER_PUBLIC_KEY` | `backend`             | Issuer public key matching the secret key; must be a valid Stellar key.                      |
| `JWT_SECRET`                | `backend`             | Base JWT signing secret; at least 32 characters.                                             |
| `JWT_ACCESS_SECRET`         | `backend`             | Access-token signing secret; at least 32 characters in production.                           |
| `JWT_REFRESH_SECRET`        | `backend`             | Refresh-token signing secret; at least 32 characters in production.                          |

### Optional Environment Variables

These variables have defaults in `docker-compose.yml` and can be omitted:

```bash
# JWT token lifetime in seconds (default: 3600)
JWT_EXPIRES_IN=3600

# Optional: Sentry for error tracking (default: empty/disabled)
SENTRY_DSN=https://your_sentry_dsn@sentry.io/project_id

# Optional: CORS and public URLs
ALLOWED_ORIGINS=http://localhost:5173,http://frontend:5173,https://localhost
CORS_ORIGIN=http://localhost:5173,http://frontend:5173,https://localhost
FRONTEND_URL=http://localhost:5173

# Optional: frontend API base URL (includes the /v1 prefix)
VITE_API_URL=http://localhost:3000/api/v1

# Optional: logging and metrics
LOG_LEVEL=info
METRICS_ENABLED=true
```

Additional optional variables also have safe defaults in `docker-compose.yml` and `.env.example`:

- Database TLS: `DB_SSL`, `DB_SSL_CA`
- Server: `SWAGGER_ENABLED`, `TRUST_PROXY`
- JWT expiries: `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN`
- Stellar: `STELLAR_ANCHORING_ENABLED`
- Sentry: `ENABLE_SENTRY`
- Email delivery: `EMAIL_SERVICE`, `EMAIL_HOST`, `EMAIL_PORT`,
  `EMAIL_USERNAME`, `EMAIL_PASSWORD`, `EMAIL_FROM`, `SENDGRID_API_KEY`
- Bull Board: `BULL_BOARD_ENABLED`, `BULL_BOARD_USERNAME`,
  `BULL_BOARD_PASSWORD`
- Audit and duplicate detection: `AUDIT_RETENTION_DAYS`,
  `DUPLICATE_DETECTION_*`

### Using the Example Environment File

The recommended way to create `.env` is to copy the example, which already contains local defaults for every mandatory variable:

```bash
# Copy the example environment file
cp .env.example .env

# Edit .env with your specific configuration (replace the JWT secrets and
# Stellar keys before deploying anywhere other than local development)
```

## Service Dependencies

The services start in the following order:

1. **PostgreSQL** - Database service
2. **Redis** - Cache and job queue service
3. **Backend** - API service (waits for database and Redis)
4. **Frontend** - Web application (waits for backend)

## Database Migrations

TypeORM migrations are run automatically by the backend container on every
startup. The flow is:

1. Docker Compose waits for the Postgres health-check to pass (`pg_isready`).
2. The backend container starts and executes `docker-entrypoint.sh`.
3. The script runs `typeorm migration:run -d dist/database/data-source.js`,
   applying any pending migrations in timestamp order.
4. If migrations succeed the NestJS application starts normally.
5. If migrations fail the container exits with a non-zero code, keeping the
   app offline until the issue is resolved — no silent schema mismatch.

**Why not the Postgres `initdb.d` directory?**  
The Postgres image only executes top-level `.sql` and `.sh` files in
`/docker-entrypoint-initdb.d/` and only on the very first container startup
(empty data volume). TypeORM migrations are TypeScript source files, not SQL,
and nesting them inside a subdirectory means the image ignores them entirely.
Running migrations from the backend container is the correct approach.

**Running migrations manually** (e.g. after a hotfix):

```bash
# Build first so dist/database/data-source.js exists
docker-compose exec backend sh -c "node node_modules/.bin/typeorm migration:run -d dist/database/data-source.js"

# Roll back the last migration
docker-compose exec backend sh -c "node node_modules/.bin/typeorm migration:revert -d dist/database/data-source.js"

# Show migration status
docker-compose exec backend sh -c "node node_modules/.bin/typeorm migration:show -d dist/database/data-source.js"
```

**Generating a new migration** (local dev, not inside Docker):

```bash
cd backend
npm run build
npm run migration:generate -- src/database/migrations/MyDescriptiveName
```

## Troubleshooting

### Common Issues

1. **Port conflicts**: Ensure ports 5432, 6379, 3000, and 5173 are available
2. **Environment variables**: Check that all required environment variables are set
3. **Database migrations**: The backend container runs `typeorm migration:run`
   automatically on every startup via `docker-entrypoint.sh`. Migrations are
   idempotent — already-applied migrations are skipped. If migrations fail the
   container exits with a non-zero code and Docker will not start the app
   process, making the failure visible in the logs.

### Reset Everything

```bash
# Stop all services
docker-compose down

# Remove all volumes (this will delete your data)
docker-compose down -v

# Remove all images
docker-compose down --rmi all

# Start fresh
docker-compose up --build
```

### View Service Status

```bash
# Check service status
docker-compose ps

# View logs for a specific service
docker-compose logs backend
docker-compose logs frontend
docker-compose logs postgres
docker-compose logs redis

# Follow logs in real-time
docker-compose logs -f backend
```

## Development Workflow

### Making Changes

1. **Frontend changes**: The frontend container will automatically reload
2. **Backend changes**: You may need to restart the backend service:
   ```bash
   docker-compose restart backend
   ```
3. **Database changes**: You may need to rebuild:
   ```bash
   docker-compose up --build --force-recreate backend
   ```

### Database Access

```bash
# Connect to PostgreSQL
docker-compose exec postgres psql -U stellarwave_user -d stellarwave

# Connect to Redis
docker-compose exec redis redis-cli
```

## Production Deployment

For production deployment:

1. Set `NODE_ENV=production` in your `.env` file
2. Use the production profile:
   ```bash
   docker-compose --profile production up -d
   ```
3. Configure SSL certificates in the `nginx/ssl` directory
4. Update the `nginx/nginx.conf` file with your domain configuration

## Health Checks

Each service has built-in health checks:

- **PostgreSQL**: Checks database connectivity
- **Redis**: Pings the Redis server
- **Backend**: Checks `/api/v1/health` endpoint
- **Frontend**: Checks if the web server is responding

Services will only start after their dependencies are healthy.

## Published Frontend Images

Vite bakes `VITE_API_URL` into the frontend bundle at build time, so setting it when the container starts has no effect.

- **Maintainers**: set the `VITE_API_URL` GitHub Actions variable before a release. Without it, the published image uses `http://localhost:3000/api/v1`.
- **Self-hosters**: build your own image with your API URL:

```bash
docker compose --profile production build --build-arg VITE_API_URL=https://your-domain.example/api/v1 frontend-prod
```
