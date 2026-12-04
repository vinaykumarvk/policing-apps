# MinIO server + mc built FROM SOURCE at the exact release tags LLD FR-007 §3.2 pins (AGPL-3.0, separate containers;
# open-source build, no binary from a vendor registry). Why: the minio/minio and minio/mc images are no longer pullable
# from Docker Hub / quay.io anonymously (P19 finding, docs/reviews/P19-escalation.md E-2). Same tags, same commands, same
# `mc ready local` health check. Used via docker-compose.minio-source.yml (opt-in override) until the operator decides E-2.
FROM golang:1.24-alpine AS build
RUN apk add --no-cache git
ARG MINIO_TAG=RELEASE.2025-04-22T22-12-26Z
ARG MC_TAG=RELEASE.2025-04-16T18-13-26Z
RUN git clone --depth 1 --branch "$MINIO_TAG" https://github.com/minio/minio.git /src/minio \
 && cd /src/minio && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/minio .
RUN git clone --depth 1 --branch "$MC_TAG" https://github.com/minio/mc.git /src/mc \
 && cd /src/mc && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/mc .

FROM alpine:3.20
RUN adduser -D -u 1000 minio && mkdir -p /data && chown minio /data
COPY --from=build /out/minio /usr/bin/minio
COPY --from=build /out/mc /usr/bin/mc
USER minio
EXPOSE 9000
ENTRYPOINT ["/usr/bin/minio"]
CMD ["server", "/data"]
