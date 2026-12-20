# Base image pinned by multi-arch digest, resolved 2026-12-20 from Docker Hub
# library/node:22-alpine (index sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400;
# linux/amd64 manifest sha256:b68355f52e69a1401b0dfa53f8655f4fe906cf92729e6a5a4b25966de109c975;
# Node 22.24.0). A digest makes the base reproducible and stops a floating tag
# from silently changing the runtime underneath the image. Bump deliberately by
# querying the registry and updating this line with a new date.
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

# edge-tts is BYO — never bundled, never installed for you (LGPLv3 upstream;
# see THIRD_PARTY_NOTICES.md). This image deliberately ships NO Python
# edge-tts toolchain: services/edge-tts-server.py is inert without the
# package, and every TTS call degrades honestly when it is absent (server
# TTS stays off, the browser's speechSynthesis speaks instead) — the same
# posture as the desktop installer, which excludes edge-tts-server.py from
# build.files. Operators who want cloud TTS supply their own image layer or
# a shippable engine (e.g. Piper, MIT). Pinned by
# test/deploy-config-conformance.test.js.

WORKDIR /app

COPY package.json package-lock.json ./
# --ignore-scripts: the build never executes dependency lifecycle scripts as
# root (supply-chain class M1/NEW-01). The runtime's prebuilt binaries come from
# optionalDependencies (sharp's @img/sharp-linuxmusl-*), while onnxruntime-node's
# postinstall exists on linux/x64 only to download unused CUDA provider binaries
# from nuget (script/install-metadata.js), and protobufjs's postinstall only
# prints a version-scheme warning — all safely skipped for this CPU container.
# /data and /app/vault are owned by the unprivileged node user so both the
# Render mount path and a bare local `docker run` can write the vault.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force \
 && mkdir -p /app/vault /data/vault \
 && chown node:node /app /app/vault /data /data/vault

COPY --chown=node:node . .

# Render injects PORT; MYTHOS_PORT in .env is the app's local fallback. NOTE:
# the HEALTHCHECK below is a separate `node -e` process and reads only the
# container environment (MYTHOS_PORT/PORT) — it does not load .env, so set
# MYTHOS_PORT as a container env var if you change the server's port.
ENV PORT=4478
ENV MYTHOS_BIND=0.0.0.0

# V2 §7.2 — MYTHOS_BIND is non-loopback here, so the server refuses to boot
# unless MYTHOS_AUTH_TOKEN is also set. NOT baked into the image (it's a
# secret) — supply it at run time, e.g.:
#   docker run -e MYTHOS_AUTH_TOKEN=... -p 4478:4478 <image>
# See mythos/.env.example for the token's full contract (Bearer header,
# mythos_token cookie, or WS ?token=).

# Non-root runtime user (NEW-01): the server never runs as root. On Render the
# persistent disk mount at /data holds BOTH the vault (/data/vault) and the
# settings file written beside it (/data/config.json from
# src/core/config/settings-store.js) — the platform must make that mount
# writable by uid 1000 (see docs/OPERATIONS-BACKUP-AND-MONITORING.md); ownership
# of a bare mounted volume is a platform property the image cannot set.
USER node

EXPOSE ${PORT}

# Real liveness probe against the auth-free /health route (outside /api).
# Port precedence mirrors src/main.js: MYTHOS_PORT wins over an injected PORT.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.MYTHOS_PORT || process.env.PORT || 4478) + '/health').then(r => r.json()).then(j => process.exit(j && j.ok === true ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/main.js"]
