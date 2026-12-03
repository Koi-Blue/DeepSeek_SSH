#!/bin/bash
set -euo pipefail
docker restart dsh-relay-edge >/dev/null
for attempt in {1..15}; do
    result=$(curl --max-time 3 --silent --output /dev/null --write-out '%{http_code}' \
        --connect-to 150.158.155.182:443:127.0.0.1:443 https://150.158.155.182/healthz) || true
    if [ "$result" != 000 ]; then
        echo "Trusted TLS connected; HTTP $result"
        exit 0
    fi
    sleep 2
done
docker logs --tail 16 dsh-relay-edge 2>&1
exit 1
