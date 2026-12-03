#!/usr/bin/env bash
# Builds the workspace and the marketing site against a deployed stack and publishes both.
#   AWS_PROFILE=... scripts/deploy-static.sh PapaDevStack
set -euo pipefail
STACK="${1:-PapaDevStack}"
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

VITE_PAPA_API_URL="$(out ApiUrl)" VITE_PAPA_COGNITO_DOMAIN="$(out CognitoDomainUrl)" \
  VITE_PAPA_COGNITO_CLIENT_ID="$(out WebClientId)" npm run build -w @papa/web
PUBLIC_PAPA_WEB_URL="$(out WebPublicUrl)" npm run build -w @papa/marketing

aws s3 sync apps/web/dist "s3://$(out WebBucketName)" --delete --region "$REGION" --only-show-errors
aws s3 sync apps/marketing/dist "s3://$(out MarketingBucketName)" --delete --region "$REGION" --only-show-errors
aws cloudfront create-invalidation --distribution-id "$(out WebDistributionId)" --paths '/*' --query Invalidation.Id --output text
aws cloudfront create-invalidation --distribution-id "$(out MarketingDistributionId)" --paths '/*' --query Invalidation.Id --output text
