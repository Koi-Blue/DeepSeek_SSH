#!/bin/bash
set -euo pipefail
ss -lnt
docker logs --tail 35 dsh-relay-edge 2>&1
curl --max-time 4 --silent --show-error --output /dev/null --write-out 'Local TLS HTTP %{http_code}\n' \
    --connect-to 150.158.155.182:443:127.0.0.1:443 https://150.158.155.182/healthz || true
if command -v nft >/dev/null; then
    nft list ruleset | grep -E 'policy|dport (22|80|443)|reject|drop' | head -30 || true
fi
