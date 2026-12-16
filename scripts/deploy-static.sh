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

# A missing value would publish a workspace with no sign-in, so stop before building.
for key in ApiUrl CognitoDomainUrl WebClientId WebPublicUrl WebBucketName MarketingBucketName WebDistributionId MarketingDistributionId; do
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

aws s3 sync apps/web/dist "s3://$OUT_WebBucketName" --delete --region "$REGION" --only-show-errors
aws s3 sync apps/marketing/dist "s3://$OUT_MarketingBucketName" --delete --region "$REGION" --only-show-errors
aws cloudfront create-invalidation --distribution-id "$OUT_WebDistributionId" --paths '/*' --query Invalidation.Id --output text
aws cloudfront create-invalidation --distribution-id "$OUT_MarketingDistributionId" --paths '/*' --query Invalidation.Id --output text
