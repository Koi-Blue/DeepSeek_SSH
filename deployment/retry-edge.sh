#!/bin/bash
set -euo pipefail

public_host=${DSH_RELAY_PUBLIC_HOST:?Set DSH_RELAY_PUBLIC_HOST to a DNS name or IPv4 address}
label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
[[ ${#public_host} -le 253 && $public_host =~ ^$label(\.$label)*$ ]] || { echo 'Invalid DSH_RELAY_PUBLIC_HOST.' >&2; exit 2; }

docker restart dsh-relay-edge >/dev/null
tls=(--max-time 3 --silent --output /dev/null --write-out '%{http_code}' --connect-to "$public_host:443:127.0.0.1:443")
for attempt in {1..15}; do
    if [[ $(curl "${tls[@]}" "https://$public_host/healthz") == 200 ]] &&
        [[ $(curl "${tls[@]}" -X POST "https://$public_host/v2/pc/refresh") == 401 ]]; then
        echo 'Trusted TLS and PC refresh route verified.'
        exit 0
    fi
    sleep 2
done
docker logs --tail 16 dsh-relay-edge 2>&1
exit 1
