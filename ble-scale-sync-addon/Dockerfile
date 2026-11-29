ARG BUILD_FROM
FROM ${BUILD_FROM} AS fork-build

USER root
ARG FORK_REPO=https://github.com/fstrydex/ble-scale-sync.git
ARG FORK_REF=main

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && git clone --depth 1 --branch "${FORK_REF}" "${FORK_REPO}" /tmp/fork \
    && cd /tmp/fork \
    && npm ci --ignore-scripts \
    && npm run build

FROM ${BUILD_FROM}

# HA add-ons run as root (/data/ is root-owned by the Supervisor)
USER root

RUN apt-get update \
    && apt-get install -y --no-install-recommends jq curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=fork-build /tmp/fork/dist/ /app/dist/
COPY --from=fork-build /tmp/fork/package.json /app/package.json

COPY run.sh /app/run.sh
# Next to the app on purpose: its `import 'yaml'` resolves from
# /app/node_modules, the same YAML library the app reads config.yaml with.
COPY addon-config.mjs /app/addon-config.mjs
RUN chmod +x /app/run.sh

ENTRYPOINT ["tini", "--", "/app/run.sh"]
