#!/usr/bin/env bash
# Creates the /obsidian-mcp/jwt-secret SSM SecureString parameter if it does not
# already exist. Safe to re-run: it never overwrites an existing secret.
#
# Uses your ambient AWS credentials (AWS_PROFILE if set) and AWS_REGION
# (defaults to us-east-1).
set -euo pipefail

PARAM_NAME="/obsidian-mcp/jwt-secret"
export AWS_REGION="${AWS_REGION:-us-east-1}"

echo "Checking for ${PARAM_NAME} in ${AWS_REGION} (profile: ${AWS_PROFILE:-default})..."

if aws ssm get-parameter --name "${PARAM_NAME}" --with-decryption >/dev/null 2>&1; then
  echo "Secret already exists. Nothing to do."
  exit 0
fi

echo "Secret not found. Generating a new 48-byte secret..."
SECRET_VALUE="$(openssl rand -base64 48)"

aws ssm put-parameter \
  --name "${PARAM_NAME}" \
  --type SecureString \
  --value "${SECRET_VALUE}" \
  --description "HS256 signing secret for the Vault OAuth server" \
  --no-overwrite

echo "Created ${PARAM_NAME}."
