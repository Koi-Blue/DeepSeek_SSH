#!/bin/bash
set -euo pipefail

public_host=${DSH_RELAY_PUBLIC_HOST:?Set DSH_RELAY_PUBLIC_HOST to a DNS name or IPv4 address}
label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
[[ ${#public_host} -le 253 && $public_host =~ ^$label(\.$label)*$ ]] || { echo 'Invalid DSH_RELAY_PUBLIC_HOST.' >&2; exit 2; }

edge_dir=/opt/dsh-relay
container=dsh-relay-edge
image=caddy:2.11.7-alpine
mkdir -p "$edge_dir"
candidate=$(mktemp "$edge_dir/caddyfile.XXXXXX")
previous=$(mktemp "$edge_dir/caddyfile.previous.XXXXXX")
trap 'rm -f "$candidate" "$previous"' EXIT

if ! docker container inspect "$container" >/dev/null 2>&1; then
    if ss -H -ltn 'sport = :443' | grep -q .; then
        echo 'Port 443 is already in use.' >&2
        exit 1
    fi
    docker pull "$image"
fi

install -d -m 0755 "$edge_dir"
cat > "$candidate" <<CADDY
{
    admin off
    auto_https disable_redirects
    default_sni $public_host
}

https://$public_host {
    tls {
        issuer acme {
            dir https://acme-v02.api.letsencrypt.org/directory
            profile shortlived
            disable_http_challenge
        }
    }

    @legacy_invite path_regexp "^/invite/[A-Za-z0-9_-]{20}/[A-Za-z0-9_-]{43}$"
    redir @legacy_invite /dsh-relay{uri} 307

    @relay path /healthz /v1/pair /v1/unpair /v1/socket /v2/login /v2/logout /v2/forget /v2/socket /v2/pc/* /v2/phone/* /dsh-relay/admin /dsh-relay/admin/* /dsh-relay/invite/*
    handle @relay {
        reverse_proxy 127.0.0.1:8787
    }
    handle {
        reverse_proxy 127.0.0.1:80
    }
}
CADDY
chmod 0644 "$candidate"

docker run --rm --network none --mount "type=bind,src=$candidate,dst=/etc/caddy/Caddyfile,readonly" \
    "$image" caddy adapt --config /etc/caddy/Caddyfile >/dev/null

origin="https://$public_host"
tls=(--connect-to "$public_host:443:127.0.0.1:443" --max-time 4)
check_relay() {
    curl -fsS "${tls[@]}" --output /dev/null "$origin/healthz" &&
        [[ $(curl -sS "${tls[@]}" -X POST --output /dev/null --write-out '%{http_code}' "$origin/v2/logout") == 401 ]] &&
        [[ $(curl -sS "${tls[@]}" -X POST --output /dev/null --write-out '%{http_code}' "$origin/v2/pc/refresh") == 401 ]]
}

check_routes() {
    local club
    check_relay &&
        curl -fsS "${tls[@]}" --output /dev/null "$origin/dsh-relay/admin/login" &&
        club=$(curl -fsSL "${tls[@]}" --max-redirs 3 "$origin/") &&
        [[ "$club" == *'/static/style.css'* && "$club" == *'/captcha.png'* ]]
}

if ! docker container inspect "$container" >/dev/null 2>&1; then
    install -m 0644 "$candidate" "$edge_dir/Caddyfile"
    docker run -d --name "$container" --restart unless-stopped --network host \
        --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
        --mount "type=bind,src=$edge_dir/Caddyfile,dst=/etc/caddy/Caddyfile,readonly" \
        --mount type=volume,src=dsh-relay-caddy-data,dst=/data \
        --mount type=volume,src=dsh-relay-caddy-config,dst=/config "$image" >/dev/null
elif ! cmp -s "$candidate" "$edge_dir/Caddyfile"; then
    cp "$edge_dir/Caddyfile" "$previous"
    cat "$candidate" > "$edge_dir/Caddyfile"
    if docker restart "$container" >/dev/null; then
        for attempt in {1..8}; do
            if check_routes; then
                echo 'HTTPS routes reach the club home and DSH relay.'
                exit 0
            fi
            sleep 1
        done
    fi
    cat "$previous" > "$edge_dir/Caddyfile"
    docker restart "$container" >/dev/null
    echo 'Restored previous HTTPS routing after the health check failed.' >&2
    exit 1
fi

docker ps --filter "name=^/${container}$" --format '{{.Names}} {{.Status}}'
for attempt in {1..15}; do
    if check_relay; then exit 0; fi
    sleep 2
done
echo 'HTTPS relay routes are not ready. Check certificate issuance and the installed relay version.' >&2
exit 1
