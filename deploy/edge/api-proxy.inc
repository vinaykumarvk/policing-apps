# Rules for every /api/ location, platform and domain (D-P2-2). The caller adds proxy_pass and Host.
include /etc/nginx/edge/upstream-proxy.inc;
proxy_set_header X-Platform-Edge "";
# Correlation id: always the edge's $request_id (client values overwritten), also as X-Correlation-ID, echoed back.
proxy_set_header X-Request-Id $request_id;
proxy_set_header X-Correlation-ID $request_id;
proxy_hide_header X-Request-Id;
add_header X-Request-Id $request_id always;
include /etc/nginx/edge/edge-headers.inc;
# 30 requests/s per client, burst 60; excess -> 429 RATE_LIMITED (error_page at server level).
limit_req zone=edge_api burst=60 nodelay;
client_max_body_size 26m;
proxy_read_timeout 60s;
