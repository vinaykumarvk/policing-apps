# D-P2-2: every response carries Strict-Transport-Security and X-Content-Type-Options: nosniff. Used by proxied domain
# and API locations, which keep the upstream's own CSP/frame headers (no platform CSP on domain pages). The upstream's
# copies of these two are hidden so the client sees exactly one value.
proxy_hide_header Strict-Transport-Security;
proxy_hide_header X-Content-Type-Options;
add_header Strict-Transport-Security "max-age=63072000; includeSubDomains; preload" always;
add_header X-Content-Type-Options "nosniff" always;
