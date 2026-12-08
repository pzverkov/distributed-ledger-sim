FROM rust:1.100-bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85 AS build
# Set REDPANDA=1 to compile the Kafka-API broker (links librdkafka via cmake).
# Default build stays lean and pulls none of this.
ARG REDPANDA=0
WORKDIR /src
RUN if [ "$REDPANDA" = "1" ]; then \
      apt-get update && \
      apt-get install -y --no-install-recommends cmake build-essential pkg-config && \
      rm -rf /var/lib/apt/lists/*; \
    fi
COPY Cargo.toml Cargo.lock ./
# Stub the bin and the declared bench target so the dependency-cache build can
# resolve all manifest targets before the real sources are copied.
RUN mkdir -p src benches && echo 'fn main(){}' > src/main.rs && echo 'fn main(){}' > benches/messaging.rs
RUN if [ "$REDPANDA" = "1" ]; then cargo build --release --locked --features redpanda; else cargo build --release --locked; fi
COPY . .
# Build metadata read by option_env! at compile time; set after the dep-cache
# build so a changing SHA does not bust the dependency layer. The version itself
# stays in Cargo.toml.
ARG GIT_SHA=
ARG BUILD_TIME=
ENV GIT_SHA=${GIT_SHA} BUILD_TIME=${BUILD_TIME}
RUN if [ "$REDPANDA" = "1" ]; then cargo build --release --locked --features redpanda; else cargo build --release --locked; fi

FROM gcr.io/distroless/cc:nonroot@sha256:46bae1955087b0be4992274c775bbc94896c664fad4a45c0ab0cbbb6d4cf47ea
COPY --from=build /src/target/release/time-ledger-sim-rust /usr/local/bin/sim-rust
USER nonroot:nonroot
EXPOSE 8081
ENTRYPOINT ["/usr/local/bin/sim-rust"]
