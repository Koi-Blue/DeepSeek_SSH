#!/bin/bash
set -euo pipefail

public_host=${DSH_RELAY_PUBLIC_HOST:?Set DSH_RELAY_PUBLIC_HOST to a DNS name or IPv4 address}
label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
[[ ${#public_host} -le 253 && $public_host =~ ^$label(\.$label)*$ ]] || { echo 'Invalid DSH_RELAY_PUBLIC_HOST.' >&2; exit 2; }

ss -lnt
docker logs --tail 35 dsh-relay-edge 2>&1
curl --max-time 4 --silent --show-error --output /dev/null --write-out 'Local TLS HTTP %{http_code}\n' \
    --connect-to "$public_host:443:127.0.0.1:443" "https://$public_host/healthz" || true
curl --max-time 4 --silent --show-error -X POST --output /dev/null --write-out 'PC refresh HTTP %{http_code} (expected 401)\n' \
    --connect-to "$public_host:443:127.0.0.1:443" "https://$public_host/v2/pc/refresh" || true
if command -v nft >/dev/null; then
    nft list ruleset | grep -E 'policy|dport (22|80|443)|reject|drop' | head -30 || true
fi
