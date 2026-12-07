FROM golang:1.26@sha256:dd1390438221f8eeb6ac8d2c298a22a55a7212a09d2e66bee100f6103e036d62 as build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
# Build metadata injected via ldflags; the version itself stays in version.go.
ARG BUILD_COMMIT=unknown
ARG BUILD_DATE=unknown
RUN CGO_ENABLED=0 GOOS=linux go build \
      -ldflags "-X 'time-ledger-sim/go/internal/web.buildCommit=${BUILD_COMMIT}' -X 'time-ledger-sim/go/internal/web.buildDate=${BUILD_DATE}'" \
      -o /out/sim-go ./cmd/sim-go

FROM gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
WORKDIR /
COPY --from=build /out/sim-go /sim-go
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/sim-go"]
