FROM ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb

ARG DEBIAN_FRONTEND=noninteractive

# Tauri v2 + FlowMic Linux desktop build dependencies on Ubuntu 22.04 (glibc 2.35).
# Matches apps/desktop/src-tauri/Cargo.toml, .github/workflows/verify-linux.yml,
# and scripts/pack-portable.mjs (libarchive-tools provides /usr/bin/bsdtar).
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    curl \
    file \
    git \
    libarchive-tools \
    libayatana-appindicator3-dev \
    libdbus-1-dev \
    libgtk-3-dev \
    libjavascriptcoregtk-4.1-dev \
    librsvg2-dev \
    libsoup-3.0-dev \
    libssl-dev \
    libwebkit2gtk-4.1-dev \
    libx11-dev \
    libxtst-dev \
    patchelf \
    pkg-config \
    unzip \
    xdg-utils \
    xz-utils \
    zip \
  && rm -rf /var/lib/apt/lists/*

# Official Node.js v22.22.3 binary (matches scripts/vendor/bundled-node.mjs).
ARG NODE_VERSION=v22.22.3
ARG NODE_TARBALL_SHA256=2e5d13569282d016861fae7c8f935e741693c269101a5bebcf761a5376d1f99f
ARG NODE_BIN_SHA256=e6ec2c188d83d813f81f2de8aea084d74dce603ac1abedd0a30ad941b10087b2
RUN curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/node.tar.xz \
  && echo "${NODE_TARBALL_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
  && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
  && rm -f /tmp/node.tar.xz \
  && echo "${NODE_BIN_SHA256}  /usr/local/bin/node" | sha256sum -c - \
  && node -v | grep -qx "${NODE_VERSION}"

# Pinned pnpm (matches root package.json packageManager), verified by SHA-256.
ARG PNPM_VERSION=9.15.9
ARG PNPM_TARBALL_SHA256=cf86a7ad764406395d4286a6d09d730711720acc6d93e9dce9ac7ac4dc4a28a7
RUN curl -fsSL "https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz" -o /tmp/pnpm.tgz \
  && echo "${PNPM_TARBALL_SHA256}  /tmp/pnpm.tgz" | sha256sum -c - \
  && npm install -g /tmp/pnpm.tgz \
  && rm -f /tmp/pnpm.tgz \
  && npm cache clean --force \
  && pnpm --version | grep -qx "${PNPM_VERSION}"

# Pinned Rust 1.95.0 toolchain via SHA-256 verified rustup-init binary, stored
# outside $CARGO_HOME mount overrides.
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH="/usr/local/cargo/bin:/usr/local/bin:${PATH}"
ARG RUSTUP_VERSION=1.29.4
ARG RUSTUP_INIT_SHA256=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13
ARG RUST_VERSION=1.95.0
RUN curl -fsSL "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init" -o /tmp/rustup-init \
  && echo "${RUSTUP_INIT_SHA256}  /tmp/rustup-init" | sha256sum -c - \
  && chmod 0755 /tmp/rustup-init \
  && /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" \
  && rm -f /tmp/rustup-init \
  && rustup component add --toolchain "${RUST_VERSION}" clippy rustfmt \
  && chmod -R a+rX /usr/local/rustup /usr/local/cargo \
  && rustc --version | grep -q " ${RUST_VERSION} "

# Allow git commands inside bind-mounted host checkouts under any UID.
RUN git config --system --add safe.directory '*'
