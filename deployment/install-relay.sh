#!/bin/bash
set -euo pipefail

public_host=${DSH_RELAY_PUBLIC_HOST:?Set DSH_RELAY_PUBLIC_HOST to a DNS name or IPv4 address}
label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
[[ ${#public_host} -le 253 && $public_host =~ ^$label(\.$label)*$ ]] || { echo 'Invalid DSH_RELAY_PUBLIC_HOST.' >&2; exit 2; }

relay_dir=/opt/dsh-relay
state_dir=/var/lib/dsh-relay
state_path=$state_dir/state.json
unit=/etc/systemd/system/dsh-relay.service
invite_env=/etc/dsh-relay/invite.env

if [[ ${1:-} == --enable-invites ]]; then
    IFS= read -r admin_digest
    [[ "$admin_digest" =~ ^[0-9a-f]{64}$ ]]
    install -d -m 0700 /etc/dsh-relay
    if [[ -f "$invite_env" ]]; then
        if ! grep -Fxq "DSH_RELAY_ADMIN_PASSWORD_SHA256=$admin_digest" "$invite_env"; then
            echo 'The saved Windows admin password differs from the configured server password.' >&2
            exit 1
        fi
        if ! grep -Fxq "DSH_RELAY_WEB_ORIGIN=https://$public_host" "$invite_env"; then
            invite_temp=$(mktemp /etc/dsh-relay/.invite.env.XXXXXX)
            trap 'rm -f "$invite_temp"' EXIT
            sed '/^DSH_RELAY_WEB_ORIGIN=/d' "$invite_env" > "$invite_temp"
            printf '\nDSH_RELAY_WEB_ORIGIN=https://%s\n' "$public_host" >> "$invite_temp"
            mv -f "$invite_temp" "$invite_env"
        fi
    else
        invite_temp=$(mktemp /etc/dsh-relay/.invite.env.XXXXXX)
        trap 'rm -f "$invite_temp"' EXIT
        web_key=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
        {
            printf 'DSH_RELAY_WEB_ORIGIN=https://%s\n' "$public_host"
            printf 'DSH_RELAY_ADMIN_PASSWORD_SHA256=%s\n' "$admin_digest"
            printf 'DSH_RELAY_WEB_KEY=%s\n' "$web_key"
        } > "$invite_temp"
        mv -f "$invite_temp" "$invite_env"
    fi
elif [[ -f "$invite_env" ]] && ! grep -Fxq "DSH_RELAY_WEB_ORIGIN=https://$public_host" "$invite_env"; then
    echo 'Public host differs from the invite origin. Use --enable-invites to confirm the change.' >&2
    exit 1
fi

state_digest=
if [[ -f "$state_path" ]]; then
    state_digest=$(sha256sum "$state_path" | cut -d' ' -f1)
fi

getent passwd dsh-relay >/dev/null || useradd --system --user-group --home-dir "$state_dir" --shell /usr/sbin/nologin dsh-relay
install -d -m 0700 -o dsh-relay -g dsh-relay "$state_dir"
if [ -f "$relay_dir/dsh-relay" ] && [ -f "$unit" ]; then
    cp -p "$relay_dir/dsh-relay" "$relay_dir/dsh-relay.previous"
    cp -p "$unit" "$relay_dir/dsh-relay.service.previous"
fi
install -o root -g root -m 0755 "$relay_dir/dsh-relay.incoming" "$relay_dir/dsh-relay.new"
mv -f "$relay_dir/dsh-relay.new" "$relay_dir/dsh-relay"
rm -f "$relay_dir/dsh-relay.incoming"

if [ ! -e "$state_path" ]; then
    runuser -u dsh-relay -- env DSH_RELAY_STATE="$state_path" \
        "$relay_dir/dsh-relay" provision --username dsh --output "$state_dir/bootstrap.json"
fi

cat > "$unit" <<'UNIT'
[Unit]
Description=DSH Remote Relay
Wants=network-online.target
After=network-online.target

[Service]
User=dsh-relay
Group=dsh-relay
Environment=DSH_RELAY_STATE=/var/lib/dsh-relay/state.json
Environment=DSH_RELAY_HOST=127.0.0.1
Environment=DSH_RELAY_PORT=8787
Environment=DSH_RELAY_DISABLE_LEGACY=1
EnvironmentFile=-/etc/dsh-relay/invite.env
ExecStart=/opt/dsh-relay/dsh-relay serve
Restart=on-failure
RestartSec=2s
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/dsh-relay
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable dsh-relay.service
if systemctl restart dsh-relay.service; then
    for attempt in {1..10}; do
        if curl -fsS --max-time 2 http://127.0.0.1:8787/healthz &&
            [ "$(curl -sS --max-time 2 --output /dev/null --write-out '%{http_code}' -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8787/v2/login)" = 400 ] &&
            [ "$(curl -sS --max-time 2 --output /dev/null --write-out '%{http_code}' -X POST http://127.0.0.1:8787/v2/logout)" = 401 ] &&
            [ "$(curl -sS --max-time 2 --output /dev/null --write-out '%{http_code}' -X POST http://127.0.0.1:8787/v2/pc/refresh)" = 401 ] &&
            { [[ ! -f "$invite_env" ]] || curl -fsS --max-time 2 --output /dev/null http://127.0.0.1:8787/dsh-relay/admin/login; }; then
            echo 'Shared ID login endpoint is ready.'
            if [[ -n "$state_digest" ]] && [[ "$(sha256sum "$state_path" | cut -d' ' -f1)" == "$state_digest" ]]; then
                echo 'Existing relay state is byte-for-byte unchanged.'
            fi
            exit 0
        fi
        sleep 1
    done
fi
journalctl -u dsh-relay.service --no-pager -n 20 >&2
if [ -f "$relay_dir/dsh-relay.previous" ] && [ -f "$relay_dir/dsh-relay.service.previous" ]; then
    install -m 0755 "$relay_dir/dsh-relay.previous" "$relay_dir/dsh-relay.rollback"
    mv -f "$relay_dir/dsh-relay.rollback" "$relay_dir/dsh-relay"
    install -m 0644 "$relay_dir/dsh-relay.service.previous" "$unit"
    systemctl daemon-reload
    systemctl restart dsh-relay.service
    echo 'Restored previous relay after failed health check.' >&2
fi
exit 1
