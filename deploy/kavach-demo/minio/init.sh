#!/bin/sh
# minio-init (LLD FR-007 §3.1, §4 step 8; LLD FR-005/FR-006 object store): buckets, the least-privilege kavach-rw user
# and policy, and default SSE-S3 encryption on both buckets (AMB-20 encryption at rest; KMS key MINIO_KMS_SECRET_KEY).
# Runs in minio/mc with secrets/minio-root.env (root) + MINIO_ACCESS_KEY/MINIO_SECRET_KEY (app user) from the compose env.
# Idempotent. Prints names only.
set -eu
: "${MINIO_ROOT_USER:?secrets/minio-root.env missing}" "${MINIO_ROOT_PASSWORD:?}" "${MINIO_ACCESS_KEY:?}" "${MINIO_SECRET_KEY:?}"
IMG="${MINIO_BUCKET_IMAGES:-kavach-images}"
DOC="${MINIO_BUCKET_DOCUMENTS:-kavach-documents}"
mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
for b in "$IMG" "$DOC"; do
  mc mb --ignore-existing "local/$b"
  mc encrypt set sse-s3 "local/$b"
  mc anonymous set none "local/$b"
done
# policy file with the bucket names substituted (kavach-rw.json uses kavach-images / kavach-documents)
sed -e "s/kavach-images/$IMG/g" -e "s/kavach-documents/$DOC/g" /init/kavach-rw.json > /tmp/kavach-rw.json
mc admin policy create local kavach-rw /tmp/kavach-rw.json 2>/dev/null || mc admin policy create local kavach-rw /tmp/kavach-rw.json
mc admin user add local "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null
mc admin policy attach local kavach-rw --user "$MINIO_ACCESS_KEY" 2>/dev/null || true
echo "minio-init: buckets $IMG, $DOC (SSE-S3, private); user $MINIO_ACCESS_KEY with policy kavach-rw"
