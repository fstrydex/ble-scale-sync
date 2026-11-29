ARG BUILD_FROM=node:22-bookworm-slim
FROM ${BUILD_FROM} AS fork-build

USER root
ARG BUILD_VERSION=1.42.2
ARG FORK_REPO=https://github.com/fstrydex/ble-scale-sync.git
ARG FORK_REF=main

RUN echo "Building ble-scale-sync fork ${BUILD_VERSION} (${FORK_REF})" \
    && apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && git clone --depth 1 --branch "${FORK_REF}" "${FORK_REPO}" /src \
    && git -C /src rev-parse --short HEAD > /src/.fork-rev \
    && cd /src \
    && npm ci --ignore-scripts \
    && npm run build

FROM python:3.12-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337 AS python

FROM ${BUILD_FROM} AS native

USER root

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential \
      libbluetooth-dev \
      libusb-1.0-0-dev \
      libdbus-1-dev \
      libffi-dev \
      libssl-dev \
      libcurl4-openssl-dev \
    && rm -rf /var/lib/apt/lists/*

COPY --from=python /usr/local/bin/python3.12 /usr/local/bin/python3.12
COPY --from=python /usr/local/lib/python3.12 /usr/local/lib/python3.12
COPY --from=python /usr/local/lib/libpython3.12.so* /usr/local/lib/
COPY --from=python /usr/local/include/python3.12 /usr/local/include/python3.12
RUN ln -s /usr/local/bin/python3.12 /usr/local/bin/python3 && \
    ln -s /usr/local/bin/python3.12 /usr/local/bin/python && \
    ldconfig

WORKDIR /app
COPY --from=fork-build /src/requirements.txt ./
RUN python3 -m pip install --no-cache-dir -r requirements.txt

COPY --from=fork-build /src/package.json /src/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM ${BUILD_FROM}

# HA add-ons run as root (/data/ is root-owned by the Supervisor)
USER root

ARG BUILD_VERSION=1.42.2
ENV APP_BUILD_CHANNEL="fork-${BUILD_VERSION}"

RUN apt-get update && apt-get install -y --no-install-recommends \
      bluez \
      libbluetooth3 \
      libusb-1.0-0 \
      libdbus-1-3 \
      libffi8 \
      libssl3 \
      libcurl4 \
      libsqlite3-0 \
      libreadline8 \
      libncursesw6 \
      libgdbm6 \
      libnsl2 \
      tini \
      rfkill \
      libcap2-bin \
      jq \
      curl \
    && rm -rf /var/lib/apt/lists/* \
    && setcap cap_net_admin+ep /usr/bin/btmgmt

COPY --from=native /usr/local/bin/python3.12 /usr/local/bin/python3.12
COPY --from=native /usr/local/lib/python3.12 /usr/local/lib/python3.12
COPY --from=native /usr/local/lib/libpython3.12.so* /usr/local/lib/
RUN ln -s /usr/local/bin/python3.12 /usr/local/bin/python3 && \
    ln -s /usr/local/bin/python3.12 /usr/local/bin/python && \
    ldconfig

WORKDIR /app

COPY --from=fork-build /src/package.json /src/package-lock.json /src/.fork-rev ./
COPY --from=native /app/node_modules ./node_modules
COPY --from=fork-build /src/dist/ ./dist/
COPY --from=fork-build /src/garmin-scripts/ ./garmin-scripts/

COPY run.sh /app/run.sh
# Next to the app on purpose: its `import 'yaml'` resolves from
# /app/node_modules, the same YAML library the app reads config.yaml with.
COPY addon-config.mjs /app/addon-config.mjs
RUN chmod +x /app/run.sh

ENTRYPOINT ["tini", "--", "/app/run.sh"]
