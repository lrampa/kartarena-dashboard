#!/usr/bin/env bash
# Deploy kartarena-dashboard: SAM stack + static files with WSS_API patched.
# Usage: ./deploy.sh --profile <aws-profile> [--region <region>]
set -euo pipefail

PROFILE=""
REGION="eu-central-1"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --profile) PROFILE="$2"; shift 2 ;;
        --region) REGION="$2"; shift 2 ;;
        *) echo "Unknown arg: $1"; exit 1 ;;
    esac
done

PROFILE_ARGS=()
if [[ -n "$PROFILE" ]]; then
    PROFILE_ARGS=(--profile "$PROFILE")
fi

STACK_NAME="kartarena-dashboard"

echo "==> Deploying SAM stack..."
sam deploy --resolve-s3 "${PROFILE_ARGS[@]}" --region "$REGION" \
    --capabilities CAPABILITY_IAM --no-confirm-changeset \
    --stack-name "$STACK_NAME"

echo "==> Reading stack outputs..."
OUTPUTS=$(aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs" \
    --output json "${PROFILE_ARGS[@]}" --region "$REGION")

BUCKET=$(echo "$OUTPUTS" | python3 -c "import sys,json; print(next(o['OutputValue'] for o in json.load(sys.stdin) if o['OutputKey']=='BucketName'))")
WSS_URL=$(echo "$OUTPUTS" | python3 -c "import sys,json; print(next(o['OutputValue'] for o in json.load(sys.stdin) if o['OutputKey']=='WebSocketURL'))")
DASHBOARD_URL=$(echo "$OUTPUTS" | python3 -c "import sys,json; print(next(o['OutputValue'] for o in json.load(sys.stdin) if o['OutputKey']=='DashboardURL'))")
DIST_ID=$(aws cloudfront list-distributions \
    --query "DistributionList.Items[?Origins.Items[0].DomainName.contains(@, '${BUCKET}')].Id | [0]" \
    --output text "${PROFILE_ARGS[@]}" --region "$REGION")

echo "    Bucket:    $BUCKET"
echo "    WSS URL:   $WSS_URL"
echo "    Dashboard: $DASHBOARD_URL"
echo "    Dist ID:   $DIST_ID"

echo "==> Patching WSS_API in static files..."
TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT

for f in index.html pit.html; do
    sed "s|wss://PLACEHOLDER.execute-api.eu-central-1.amazonaws.com/prod|${WSS_URL}|g" "$f" > "$TMPDIR/$f"
done
cp race-engine.js "$TMPDIR/race-engine.js"

echo "==> Uploading static files..."
aws s3 cp "$TMPDIR/index.html" "s3://$BUCKET/index.html" --content-type "text/html; charset=utf-8" "${PROFILE_ARGS[@]}" --region "$REGION"
aws s3 cp "$TMPDIR/pit.html" "s3://$BUCKET/pit.html" --content-type "text/html; charset=utf-8" "${PROFILE_ARGS[@]}" --region "$REGION"
aws s3 cp "$TMPDIR/race-engine.js" "s3://$BUCKET/race-engine.js" --content-type "application/javascript; charset=utf-8" "${PROFILE_ARGS[@]}" --region "$REGION"

echo "==> Invalidating CloudFront cache..."
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/*" "${PROFILE_ARGS[@]}" > /dev/null

echo "==> Done! Site: $DASHBOARD_URL"
