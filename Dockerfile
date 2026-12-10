# engram: native Rust + Postgres/pgvector memory engine + gateway (gbrain retired).
FROM rust:1.85-bookworm AS rust-builder

WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release -p engram-core-ffi

FROM oven/bun:1.3.10-debian

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 util-linux \
  && rm -rf /var/lib/apt/lists/*

# Minimal stub retained for Cloud Run worker-sandbox preflight contract compatibility.
RUN printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/gbrain && chmod +x /usr/local/bin/gbrain
ENV GBRAIN_BIN=/usr/local/bin/gbrain
ENV ENGRAM_MEMORY_ENGINE=native

ARG TARGETARCH
ARG CLOUD_SQL_PROXY_VERSION=2.14.2
# BuildKit supplies TARGETARCH for native amd64 and arm64 builds. The proxy is
# dormant on self-hosted installs unless ENGRAM_CLOUDSQL_INSTANCE is configured.
ADD https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v${CLOUD_SQL_PROXY_VERSION}/cloud-sql-proxy.linux.${TARGETARCH} /usr/local/bin/cloud-sql-proxy
# Checksums published with https://github.com/GoogleCloudPlatform/cloud-sql-proxy/releases/tag/v2.14.2
RUN case "$TARGETARCH" in \
      amd64) proxy_sha=2f819e6e47e9026fa467cf55ca88eb674c698f8a93aecf940a364b4432c933f5 ;; \
      arm64) proxy_sha=c26d80b492002dfc6d525a0f2af60fbdf0c3873fd310fe1f1dba22a32663035b ;; \
      *) echo "Unsupported Cloud SQL proxy architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
  && printf '%s  %s\n' "$proxy_sha" /usr/local/bin/cloud-sql-proxy | sha256sum -c - \
  && chmod 0755 /usr/local/bin/cloud-sql-proxy

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production \
  && bun -e 'import { Resvg } from "@resvg/resvg-js"; const png = new Resvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1\" height=\"1\"></svg>").render().asPng(); if (png.length < 8) throw new Error("PNG renderer unavailable");'
COPY --from=rust-builder /build/target/release/libengram_core_ffi.so ./target/release/libengram_core_ffi.so
COPY gateway ./gateway
COPY cli ./cli
COPY web ./web
COPY shim ./shim
COPY deploy/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY deploy/runtime-entrypoint.sh /usr/local/bin/engram-runtime
COPY deploy/worker-entrypoint.sh /usr/local/bin/worker-entrypoint
COPY deploy/cloudrun-worker.py /usr/local/bin/cloudrun-worker
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/engram-runtime /usr/local/bin/worker-entrypoint /usr/local/bin/cloudrun-worker \
  && test "$(id -u bun):$(id -g bun)" = "1000:1000" \
  && test -x /usr/bin/setpriv

RUN mkdir -p /gbrain-homes /gbrain-work /sandbox-empty \
  && chown bun:bun /gbrain-homes

ENV GBRAIN_HOMES_DIR=/gbrain-homes
ENV PORT=8080
EXPOSE 8080
# The Cloud Run egress launcher creates veth devices as root. The entrypoint
# drops all other deployment/job paths before starting any database proxy.
USER root
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD []
