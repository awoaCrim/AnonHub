# The tested upstream digest contains amd64 QQ binaries only.
ARG NAPCAT_IMAGE=mlikiowa/napcat-docker@sha256:d00a30e32f76d59a6c7de6b62985defb36b8889a7deaf1fb024170b8955298b6
FROM node:24.14.0-bookworm-slim AS node-runtime

FROM ${NAPCAT_IMAGE} AS runtime-base
USER root
# The pinned image force-configures QQ with xdg-utils missing. Repair that
# existing graph alone: --fix-broken with new tools does not resolve their
# transitive dependencies. Then install tools normally; never remove QQ.
# FFmpeg: agent-wechat prepares WeChat voice, video and some image previews with it.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove --fix-broken xdg-utils \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove openssh-client supervisor tini ca-certificates python3-pkg-resources ffmpeg \
 && apt-get check \
 && rm -rf /var/lib/apt/lists/*

# Compile native dependencies against the same libc as the final QQ runtime.
FROM runtime-base AS build
COPY --from=node-runtime /usr/local/ /usr/local/
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ pkg-config liblzma-dev \
 && rm -rf /var/lib/apt/lists/*
ENV npm_config_nodedir=/usr/local
WORKDIR /opt/yesimbot
COPY . .
RUN --mount=type=cache,id=yesimbot-yarn,target=/root/.yarn/berry/cache,sharing=locked \
    chmod +x .yarn/releases/yarn-4.12.0.cjs \
 && ln -sf /opt/yesimbot/.yarn/releases/yarn-4.12.0.cjs /usr/local/bin/yarn \
 && yarn install --immutable \
 && yarn turbo run build --concurrency 2
# Keep workspace links and locked native dependencies in their original paths.
# Only allowlisted source enters the final image (no operator configuration).
RUN --mount=type=cache,id=yesimbot-yarn,target=/root/.yarn/berry/cache,sharing=locked \
    YARN_ENABLE_IMMUTABLE_INSTALLS=true yarn workspaces focus @yesimbot/distribution-app --production \
 && node docker/prepare-runtime.mjs

# The agent-wechat daemon (WeChat) source, a checksum-pinned upstream tag. Where GitHub is unreachable, pass a
# directory holding the same tarball: --build-context agent-wechat-source=<dir with agent-wechat.tar.gz>.
FROM scratch AS agent-wechat-source
ADD https://github.com/thisnick/agent-wechat/archive/refs/tags/v3.4.1.tar.gz /agent-wechat.tar.gz

# The daemon built as upstream's release does (deploy/native/Dockerfile), with forwarded-media.patch: a forwarded chat
# history lists its items as `#N time sender: text`, and each image, video or file in it is a media asset carrying
# `recordItem` N, which the WeChat bridge downloads. Its /v1 API is upstream's otherwise.
FROM rust:1.93.1-bookworm AS agent-wechat
RUN apt-get update \
 && apt-get install -y --no-install-recommends cmake \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY --from=agent-wechat-source /agent-wechat.tar.gz /tmp/agent-wechat.tar.gz
COPY docker/agent-wechat/forwarded-media.patch /tmp/forwarded-media.patch
RUN echo "6fb6be5af26281ffae6be27a9b58cced26466745548b6830ecb9a431eea62e50  /tmp/agent-wechat.tar.gz" | sha256sum -c - \
 && tar xzf /tmp/agent-wechat.tar.gz --strip-components=1 \
 && patch -d packages/native-client-rust -p1 < /tmp/forwarded-media.patch
# Where crates.io and static.rust-lang.org are slow, name mirrors: --build-arg CARGO_MIRROR=sparse+https://…/index/
# --build-arg RUSTUP_MIRROR=https://….
ARG CARGO_MIRROR=""
ARG RUSTUP_MIRROR=""
RUN --mount=type=cache,id=agent-wechat-cargo,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=agent-wechat-target,target=/build/packages/native-client-rust/target,sharing=locked \
    if [ -n "$CARGO_MIRROR" ]; then \
      printf '[source.crates-io]\nreplace-with = "mirror"\n[source.mirror]\nregistry = "%s"\n' "$CARGO_MIRROR" > "$CARGO_HOME/config.toml"; \
    fi \
 && if [ -n "$RUSTUP_MIRROR" ]; then export RUSTUP_DIST_SERVER="$RUSTUP_MIRROR"; fi \
 && cargo build --release --locked --manifest-path packages/native-client-rust/Cargo.toml --package wx-native \
 && install -D -m 755 packages/native-client-rust/target/release/wx /opt/agent-wechat/wx \
 && install -m 644 LICENSE /opt/agent-wechat/LICENSE \
 && install -m 644 packages/cli/THIRD_PARTY_NOTICES.txt /opt/agent-wechat/THIRD-PARTY-NOTICES.txt \
 && echo "v3.4.1+forwarded-media" > /opt/agent-wechat/VERSION

# An account as separate containers (leave-koishi 6.7) on one shared network, so each restarts alone
# (docs/account-runtime-manager.md): the application (`--target app`), the unmodified NapCat image, and agent-wechat
# (`--target wechat`), whose image also holds the shared network. The wechat image changes only with the daemon.
FROM node-runtime AS wechat
# FFmpeg: agent-wechat prepares WeChat voice, video and some image previews with it.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tini ca-certificates ffmpeg \
 && rm -rf /var/lib/apt/lists/*
COPY --from=agent-wechat /opt/agent-wechat/ /opt/agent-wechat/
COPY docker/start-wechat.sh /opt/yesimbot/start-wechat.sh
ENV KOISHI_STATE_DIR=/var/lib/yesimbot
ENTRYPOINT ["/bin/sh", "/opt/yesimbot/start-wechat.sh"]

FROM node-runtime AS app-base
# FFmpeg: Core transcodes images and compresses videos with it.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-client supervisor tini ca-certificates ffmpeg \
 && rm -rf /var/lib/apt/lists/*

# Native dependencies compiled against the app image's own libc.
FROM app-base AS app-build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ pkg-config liblzma-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/yesimbot
COPY . .
RUN --mount=type=cache,id=yesimbot-app-yarn,target=/root/.yarn/berry/cache,sharing=locked \
    chmod +x .yarn/releases/yarn-4.12.0.cjs \
 && ln -sf /opt/yesimbot/.yarn/releases/yarn-4.12.0.cjs /usr/local/bin/yarn \
 && yarn install --immutable \
 && yarn turbo run build --concurrency 2
RUN --mount=type=cache,id=yesimbot-app-yarn,target=/root/.yarn/berry/cache,sharing=locked \
    YARN_ENABLE_IMMUTABLE_INSTALLS=true yarn workspaces focus @yesimbot/distribution-app --production \
 && node docker/prepare-runtime.mjs

FROM app-base AS app
COPY --from=app-build /opt/yesimbot/runtime/ /opt/yesimbot/
COPY docker/ /opt/yesimbot/docker/
RUN ln -sf /opt/yesimbot/.yarn/releases/yarn-4.12.0.cjs /usr/local/bin/yarn
ENV YESIMBOT_IMAGE=app QQ_ACCOUNT="" KOISHI_STATE_DIR=/var/lib/yesimbot NAPCAT_CONFIG_DIR=/app/napcat/config NODE_PATH=/opt/yesimbot/docker/app/node_modules:/opt/yesimbot/node_modules
WORKDIR /var/lib/yesimbot
EXPOSE 5140
HEALTHCHECK --interval=30s --timeout=12s --start-period=180s --retries=3 CMD ["node", "/opt/yesimbot/docker/healthcheck.mjs"]
ENTRYPOINT ["/opt/yesimbot/docker/entrypoint.sh"]

# The host, NapCat and agent-wechat in one container: what production runs. The default target.
# npm comes along: the bot installs its MCP servers' dependencies through instance_shell.
FROM runtime-base
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/lib/node_modules/npm/ /usr/local/lib/node_modules/npm/
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY --from=build /opt/yesimbot/runtime/ /opt/yesimbot/
COPY --from=agent-wechat /opt/agent-wechat/ /opt/agent-wechat/
COPY docker/ /opt/yesimbot/docker/
RUN ln -sf /opt/yesimbot/.yarn/releases/yarn-4.12.0.cjs /usr/local/bin/yarn
ENV QQ_ACCOUNT="" KOISHI_STATE_DIR=/var/lib/yesimbot NAPCAT_CONFIG_DIR=/app/napcat/config NODE_PATH=/opt/yesimbot/docker/app/node_modules:/opt/yesimbot/node_modules
WORKDIR /var/lib/yesimbot
EXPOSE 5140
HEALTHCHECK --interval=30s --timeout=12s --start-period=180s --retries=3 CMD ["node", "/opt/yesimbot/docker/healthcheck.mjs"]
ENTRYPOINT ["/opt/yesimbot/docker/entrypoint.sh"]
