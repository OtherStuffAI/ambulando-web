FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY migrations ./migrations
COPY src ./src
ARG AMBULANDO_AI_BUILD=2026.12.17.1-4c2bc21
ENV AMBULANDO_AI_BUILD=$AMBULANDO_AI_BUILD
RUN cargo build --release --locked --bin ambulando-ai

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget && rm -rf /var/lib/apt/lists/* && useradd -r -u 10001 app
COPY --from=build /src/target/release/ambulando-ai /usr/local/bin/ambulando-ai
USER app
# All state lives in Postgres (DATABASE_URL); the container filesystem is disposable.
ENV PORT=80
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:80/health || exit 1
CMD ["ambulando-ai"]
