#!/bin/sh
# Render the platform-web edge config from env at container start, then run nginx (ADR-006 Phase 2, D-P2-2).
#   PORT                     listen port (Cloud Run sets it; default 8080)
#   PLATFORM_API_HOST        platform-api host[:port], no scheme (required)
#   EDGE_UPSTREAM_SCHEME     https (default) | http (local tests only)
#   EDGE_CLIENT_IP_FROM      unset -> rate-limit key $binary_remote_addr; xff-last -> right-most X-Forwarded-For entry
#   <D>_UI_HOST, <D>_API_HOST for D in DOPAMS FORENSIC SOCIAL_MEDIA KAVACH IQW KNOWLEDGE RAISE112: a domain's routes are rendered only when
#                            both are set; with none set the edge still serves platform-web and platform-api.
#   ENTITY_REGISTRY_API_HOST, READ_MODELS_API_HOST: API-only routes /api/entity-registry/ and /api/read-models/
#                            (D-P5-5), each rendered only when its variable is set.
#   EDGE_OTLP_GRPC_ENDPOINT  OTLP/gRPC collector host:port (ADR-006 D-P7-3). Set: the nginx OpenTelemetry module is
#                            loaded and otel.conf.template renders to conf.d/edge-otel.conf (a SERVER span per /api/
#                            request, traceparent continued or created). Unset/empty: nothing of it is rendered or
#                            loaded, and an inbound traceparent passes through unchanged.
#   EDGE_TRACE_SAMPLE_RATIO  0..1, default 1.0 (only read with EDGE_OTLP_GRPC_ENDPOINT).
# Usage: render-edge.sh [--no-exec]   (--no-exec renders and returns; used to inspect the result)
set -eu
MODE="${1:-}"

EDGE_DIR="${EDGE_DIR:-/etc/nginx/edge}"
OUT_DIR="${EDGE_OUT_DIR:-/etc/nginx/conf.d}"

die() { echo "render-edge: $*" >&2; exit 1; }
# host or host:port, no scheme, nothing nginx could read as syntax
valid_host() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$'; }

: "${PORT:=8080}"
case "$PORT" in *[!0-9]* | '') die "PORT must be numeric (got '$PORT')" ;; esac
[ -n "${PLATFORM_API_HOST:-}" ] || die "PLATFORM_API_HOST is required"
valid_host "$PLATFORM_API_HOST" || die "PLATFORM_API_HOST must be host or host:port without scheme (got '$PLATFORM_API_HOST')"

: "${EDGE_UPSTREAM_SCHEME:=https}"
case "$EDGE_UPSTREAM_SCHEME" in http | https) ;; *) die "EDGE_UPSTREAM_SCHEME must be https or http (got '$EDGE_UPSTREAM_SCHEME')" ;; esac

case "${EDGE_CLIENT_IP_FROM:-}" in
  '') EDGE_CLIENT_KEY='$binary_remote_addr' ;;
  xff-last) EDGE_CLIENT_KEY='$edge_xff_last' ;;
  *) die "EDGE_CLIENT_IP_FROM must be unset or xff-last (got '$EDGE_CLIENT_IP_FROM')" ;;
esac
export PORT PLATFORM_API_HOST EDGE_UPSTREAM_SCHEME EDGE_CLIENT_KEY

envsubst '$PORT $PLATFORM_API_HOST $EDGE_UPSTREAM_SCHEME $EDGE_CLIENT_KEY' \
  < "$EDGE_DIR/nginx.platform.conf.template" > "$OUT_DIR/default.conf"

routes="$OUT_DIR/edge-domains.inc"
: > "$routes"
rendered=""
# render_domain <env prefix> <audience> <UI mount> <UI host> <API host>
render_domain() {
  if [ -z "$4" ] || [ -z "$5" ]; then
    if [ -n "$4" ] || [ -n "$5" ]; then
      echo "render-edge: $1: only one of $1_UI_HOST / $1_API_HOST set; domain not routed" >&2
    fi
    return 0
  fi
  valid_host "$4" || die "$1_UI_HOST must be host or host:port without scheme (got '$4')"
  valid_host "$5" || die "$1_API_HOST must be host or host:port without scheme (got '$5')"
  D_AUD="$2" D_MOUNT="$3" D_UI_HOST="$4" D_API_HOST="$5" D_TOK="\$edge_tok_$(printf '%s' "$2" | tr '-' '_')" \
    envsubst '$D_AUD $D_MOUNT $D_UI_HOST $D_API_HOST $D_TOK $EDGE_UPSTREAM_SCHEME' \
    < "$EDGE_DIR/domain-routes.conf.template" >> "$routes"
  if [ "$2" = kavach ]; then
    KAVACH_UI_HOST="$4" KAVACH_API_HOST="$5" envsubst '$KAVACH_UI_HOST $KAVACH_API_HOST $EDGE_UPSTREAM_SCHEME' \
      < "$EDGE_DIR/kavach-routes.conf.template" >> "$routes"
  fi
  rendered="$rendered $2"
}

# D-P2-1 mount table (docs/spec/adr006-p2/edge-routes.json)
render_domain DOPAMS dopams dopams "${DOPAMS_UI_HOST:-}" "${DOPAMS_API_HOST:-}"
render_domain FORENSIC forensic forensic "${FORENSIC_UI_HOST:-}" "${FORENSIC_API_HOST:-}"
render_domain SOCIAL_MEDIA social-media social "${SOCIAL_MEDIA_UI_HOST:-}" "${SOCIAL_MEDIA_API_HOST:-}"
render_domain KAVACH kavach kavach "${KAVACH_UI_HOST:-}" "${KAVACH_API_HOST:-}"
# External domains joined in ADR-006 Phase 6 (D-P6-2): same template, mount = audience.
render_domain IQW iqw iqw "${IQW_UI_HOST:-}" "${IQW_API_HOST:-}"
render_domain KNOWLEDGE knowledge knowledge "${KNOWLEDGE_UI_HOST:-}" "${KNOWLEDGE_API_HOST:-}"
render_domain RAISE112 raise112 raise112 "${RAISE112_UI_HOST:-}" "${RAISE112_API_HOST:-}"

# render_api <env prefix> <audience> <API host>: API-only services (ADR-006 Phase 5, D-P5-5) — no UI mount; rendered
# only when the host variable is set, with the same headers, request id, claim stripping and token rule as domain APIs.
render_api() {
  [ -n "$3" ] || return 0
  valid_host "$3" || die "$1_API_HOST must be host or host:port without scheme (got '$3')"
  D_AUD="$2" D_API_HOST="$3" D_TOK="\$edge_tok_$(printf '%s' "$2" | tr '-' '_')" \
    envsubst '$D_AUD $D_API_HOST $D_TOK $EDGE_UPSTREAM_SCHEME' \
    < "$EDGE_DIR/api-routes.conf.template" >> "$routes"
  rendered="$rendered $2"
}
render_api ENTITY_REGISTRY entity-registry "${ENTITY_REGISTRY_API_HOST:-}"
render_api READ_MODELS read-models "${READ_MODELS_API_HOST:-}"

echo "render-edge: upstream scheme $EDGE_UPSTREAM_SCHEME; domains routed:${rendered:- none}" >&2

# Edge tracing (D-P7-3): only with EDGE_OTLP_GRPC_ENDPOINT. conf.d/*.conf is included at http level by nginx.conf.
otel_conf="$OUT_DIR/edge-otel.conf"
rm -f "$otel_conf"
NGINX_MAIN=''
if [ -n "${EDGE_OTLP_GRPC_ENDPOINT:-}" ]; then
  valid_host "$EDGE_OTLP_GRPC_ENDPOINT" || die "EDGE_OTLP_GRPC_ENDPOINT must be host:port without scheme (got '$EDGE_OTLP_GRPC_ENDPOINT')"
  ratio="${EDGE_TRACE_SAMPLE_RATIO:-1.0}"
  printf '%s' "$ratio" | grep -Eq '^([01]|[01]?\.[0-9]+)$' || die "EDGE_TRACE_SAMPLE_RATIO must be a number in 0..1 (got '$ratio')"
  pct="$(awk -v r="$ratio" 'BEGIN { if (r + 0 > 1) exit 1; printf "%.2f", r * 100 }')" \
    || die "EDGE_TRACE_SAMPLE_RATIO must be a number in 0..1 (got '$ratio')"
  case "$pct" in
    100.00) EDGE_OTEL_SAMPLER='map $uri $edge_otel_sampled { default on; }' ;;
    0.00) EDGE_OTEL_SAMPLER='map $uri $edge_otel_sampled { default off; }' ;;
    *) EDGE_OTEL_SAMPLER="split_clients \"\$otel_trace_id\" \$edge_otel_sampled { ${pct}% on; * off; }" ;;
  esac
  export EDGE_OTLP_GRPC_ENDPOINT EDGE_OTEL_SAMPLER
  envsubst '$EDGE_OTLP_GRPC_ENDPOINT $EDGE_OTEL_SAMPLER' < "$EDGE_DIR/otel.conf.template" > "$otel_conf"
  NGINX_MAIN='load_module modules/ngx_otel_module.so; '
  echo "render-edge: tracing to $EDGE_OTLP_GRPC_ENDPOINT (service platform-web, /api/ sample ${pct}%)" >&2
fi

[ "$MODE" = "--no-exec" ] && exit 0
exec nginx -g "${NGINX_MAIN}daemon off;"
