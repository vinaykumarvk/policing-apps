# Common upstream settings for every proxied location. The caller sets Host and X-Platform-Edge (nginx drops inherited
# proxy_set_header directives in a block that defines its own, so everything a location needs is set here).
proxy_http_version 1.1;
proxy_ssl_server_name on;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $edge_fwd_proto;
# Client-supplied platform headers never reach an upstream (D-P2-2); an empty value removes the header.
proxy_set_header X-Platform-Claims "";
proxy_set_header X-Platform-Claims-Verified "";
proxy_set_header X-Platform-Launch "";
proxy_set_header X-Platform-Launched "";
proxy_set_header X-Platform-Route "";
