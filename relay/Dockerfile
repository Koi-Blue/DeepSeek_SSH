FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/dsh-relay .

FROM alpine:3.23
RUN addgroup -S -g 65532 relay && adduser -S -D -H -u 65532 -G relay relay \
    && install -d -m 0700 -o relay -g relay /var/lib/dsh-relay /var/lib/dsh-relay/secrets
COPY --from=build /out/dsh-relay /usr/local/bin/dsh-relay
ENV DSH_RELAY_HOST=0.0.0.0 DSH_RELAY_PORT=8787 DSH_RELAY_STATE=/var/lib/dsh-relay/state.json
USER relay
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/dsh-relay"]
CMD ["serve"]
