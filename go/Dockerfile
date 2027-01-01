FROM golang:1.27@sha256:3e9fdd830830e9c6005d172aefd8a14aa1fd193c9975c6cb244b7810173f6d1a as build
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
