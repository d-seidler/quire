FROM node:22-bookworm AS node
FROM rust:bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake clang brotli
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && rustup target add wasm32-unknown-unknown \
    && cargo install --locked wasm-bindgen-cli --version 0.2.130
WORKDIR /src
COPY . .
RUN npm ci && bash scripts/build-web.sh \
    && cargo build --release -p quire-server

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/* && useradd --system --uid 39500 quire \
    && install -d -o quire -g quire /var/lib/quire
COPY --from=build /src/target/release/quire-server /usr/local/bin/
COPY --from=build /src/dist-web/ /usr/share/quire/web/
ENV QUIRE_WEB_DIR=/usr/share/quire/web
USER quire
VOLUME /var/lib/quire
EXPOSE 39500
HEALTHCHECK CMD curl -fsS http://127.0.0.1:39500/healthz || exit 1
ENTRYPOINT ["quire-server"]
CMD ["serve"]
