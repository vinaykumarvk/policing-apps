#!/usr/bin/env bash
# Local development certificate for the policing-platform proxy (LLD FR-015 WP-7). Writes ONLY to the git-ignored
# deploy/tls/certs/ — never commit a private key. Self-signed, 30 days, CN policing-platform.local, SAN localhost /
# policing-platform.local / 127.0.0.1. Re-running replaces the pair.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
mkdir -p certs
openssl req -x509 -sha256 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -nodes -days 30 -subj "/CN=policing-platform.local" \
  -addext "subjectAltName=DNS:localhost,DNS:policing-platform.local,IP:127.0.0.1" \
  -keyout certs/tls.key -out certs/tls.crt
chmod 600 certs/tls.key
chmod 644 certs/tls.crt
echo "wrote deploy/tls/certs/tls.crt and tls.key (git-ignored; local development only)"
