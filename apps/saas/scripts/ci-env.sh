#!/usr/bin/env bash
# Writes apps/saas/.env for CI (and for reproducing CI locally): env.example as the base, then the
# values a test run needs. Every value here is throwaway — nothing talks to a real service.
#
#   scripts/ci-env.sh                       # Postgres on localhost:5434, app on localhost:3000
#   POSTGRES_URL=postgresql://controlclaw:changeme@localhost:5446/controlclaw scripts/ci-env.sh
#
# It overwrites .env, so do not run it in a checkout whose .env you want to keep.
set -euo pipefail
cd "$(dirname "$0")/.."

POSTGRES_URL="${POSTGRES_URL:-postgresql://controlclaw:changeme@localhost:5434/controlclaw}"
APP_URL="${NEXT_PUBLIC_APP_URL:-http://localhost:3000}"
SECRETS_KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"
AUTH_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"

cp env.example .env
cat >> .env <<EOF

# --- CI overrides (scripts/ci-env.sh) ---
POSTGRES_URL="$POSTGRES_URL"
BETTER_AUTH_SECRET="$AUTH_SECRET"
BETTER_AUTH_URL="$APP_URL"
NEXT_PUBLIC_APP_URL="$APP_URL"
SIMULATE_EMAIL=true
SECRETS_ENCRYPTION_KEY="$SECRETS_KEY"
# No Stripe account here, so plans are recorded locally, as with payments off in production. The
# Stripe Checkout branch of e2e/org-switcher.spec.ts needs real Stripe test keys and is not run.
ONBOARDING_SKIP_PAYMENT=true
# The production build serves /demo/* and skips the sign-in rate limit (lib/e2e-build.ts)
NEXT_PUBLIC_CONTROLCLAW_E2E_BUILD=true
# The S3 mock the workflow runs as a service (adobe/s3mock, bucket created on start)
BACKUP_S3_BUCKET="${BACKUP_S3_BUCKET:-controlclaw-backups-ci}"
BACKUP_S3_REGION="us-east-1"
BACKUP_S3_ACCESS_KEY="controlclaw"
BACKUP_S3_SECRET_KEY="changeme123"
BACKUP_S3_ENDPOINT="${BACKUP_S3_ENDPOINT:-http://127.0.0.1:9100}"
EOF
echo "wrote $(pwd)/.env"
