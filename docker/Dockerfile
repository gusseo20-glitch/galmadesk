# GalmaDesk signaling server image.
#
# Build from the project root (docker-compose.yml in this folder does it for you):
#   docker build -f docker/Dockerfile -t galmadesk-server .
#
# Stage 1 bundles src/server into ONE file (scripts/build-server.mjs); stage 2 contains only Node.js
# and that file, and runs it as the unprivileged user "node".

# ---- stage 1: bundle --------------------------------------------------------------------------
FROM node:24-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
# Exactly the versions of package-lock.json. --ignore-scripts: nothing the bundle needs has an
# install script (the desktop-only packages that do are not used here).
# The optional secret is for building behind a TLS-inspecting proxy:
#   docker build --secret id=extra_ca,src=/path/to/ca.pem ...
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.base.json tsconfig.node.json ./
COPY scripts/build-server.mjs scripts/
COPY src/shared src/shared
COPY src/core src/core
COPY src/server src/server
# Empty = the version of package.json.
ARG GALMADESK_SERVER_VERSION=
RUN GALMADESK_SERVER_VERSION="$GALMADESK_SERVER_VERSION" node scripts/build-server.mjs --outdir /out

# ---- stage 2: runtime -------------------------------------------------------------------------
FROM node:24-slim
ENV NODE_ENV=production \
    GALMADESK_HOST=0.0.0.0 \
    GALMADESK_PORT=42562 \
    GALMADESK_DATA_DIR=/data
WORKDIR /app
COPY --from=build /out/galmadesk-server.mjs ./galmadesk-server.mjs
# The registry (device id <-> public key) is the only state: keep /data on a volume.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 42562
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.GALMADESK_PORT||42562)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# exec form: node is PID 1 and receives SIGTERM itself (graceful shutdown, clients get close code 1001)
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "/app/galmadesk-server.mjs"]
