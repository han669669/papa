#!/usr/bin/env bash
# Builds the workspace and the marketing site against a deployed stack, then publishes both without deleting anything.
#   AWS_PROFILE=... scripts/deploy-static.sh PapaDevStack            (preview: builds, compares, changes nothing remote)
#   AWS_PROFILE=... scripts/deploy-static.sh PapaDevStack --apply
# The rules for a release, a rollback and production are in docs/static-releases.md.
set -euo pipefail
STACK="${1:-PapaDevStack}"
shift || true
REGION="${AWS_REGION:-ap-southeast-2}"
if [[ "$STACK" == *Prod* && "${PAPA_ALLOW_PROD:-}" != "yes" ]]; then
  echo "Refusing to publish to a production stack without PAPA_ALLOW_PROD=yes" >&2
  exit 1
fi
out() {
  aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
cd "$(dirname "$0")/.."

# A missing value would publish a workspace with no sign-in, so stop before building.
for key in ApiUrl CognitoDomainUrl WebClientId WebPublicUrl; do
  value="$(out "$key")"
  if [[ -z "$value" || "$value" == "None" ]]; then
    echo "Stack output $key is missing on $STACK" >&2
    exit 1
  fi
  declare "OUT_$key=$value"
done

npm run build -w @papa/domain
npm run build -w @papa/ui
VITE_PAPA_API_URL="$OUT_ApiUrl" VITE_PAPA_COGNITO_DOMAIN="$OUT_CognitoDomainUrl" \
  VITE_PAPA_COGNITO_CLIENT_ID="$OUT_WebClientId" npm run build -w @papa/web
PUBLIC_PAPA_WEB_URL="$OUT_WebPublicUrl" PUBLIC_PAPA_API_URL="$OUT_ApiUrl" npm run build -w @papa/marketing

node scripts/static-release.mjs deploy "$STACK" "$@"
