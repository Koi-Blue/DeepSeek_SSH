"""Operate the configured relay server through its known SSH host key."""

import argparse
import pathlib
import re
import sys

import paramiko


HOST = "150.158.155.182"
REMOTE_DIR = "/opt/dsh-relay"


def run(connection, command, input_line=None):
    stdin, stdout, stderr = connection.exec_command(command)
    channel = stdout.channel
    channel.set_combine_stderr(True)
    if input_line is not None:
        stdin.write(input_line + "\n")
        stdin.flush()
    channel.shutdown_write()
    for line in stdout:
        sys.stdout.write(line)
    return channel.recv_exit_status()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["probe", "deploy", "admin", "bootstrap", "clear-bootstrap", "pair"])
    parser.add_argument("--script", type=pathlib.Path)
    parser.add_argument("--binary", type=pathlib.Path)
    parser.add_argument("--desktop-id")
    parser.add_argument("--enable-invites", action="store_true")
    options = parser.parse_args()
    if options.enable_invites and options.mode != "deploy":
        parser.error("Invitation setup requires deploy mode.")

    with paramiko.SSHClient() as connection:
        connection.load_system_host_keys(str(pathlib.Path.home() / ".ssh/known_hosts"))
        connection.set_missing_host_key_policy(paramiko.RejectPolicy())
        password = sys.stdin.readline().removesuffix("\n").removesuffix("\r")
        if not password:
            raise SystemExit("Missing local deployment credential.")
        admin_digest = None
        if options.enable_invites:
            admin_digest = sys.stdin.readline().strip()
            if not re.fullmatch(r"[0-9a-f]{64}", admin_digest):
                raise SystemExit("Missing or invalid local relay admin password digest.")
        connection.connect(
            HOST,
            username="root",
            password=password,
            look_for_keys=False,
            allow_agent=False,
            timeout=12,
            auth_timeout=12,
        )
        del password

        if options.mode == "probe":
            return run(connection, """
                grep -E '^(ID|VERSION_ID)=' /etc/os-release
                uname -m
                for tool in nginx caddy apache2 certbot docker python3 curl ufw nft; do
                    command -v "$tool" || true
                done
                ss -lntp
                systemctl is-active nginx caddy apache2 certbot.timer
                test ! -e /opt/dsh-relay || ls -ld /opt/dsh-relay
                for file in /etc/nginx/sites-enabled/* /etc/caddy/Caddyfile; do
                    [ -f "$file" ] && printf '%s\n' "$file"
                done
                true
            """)

        if options.mode == "bootstrap":
            with connection.open_sftp() as transfer:
                with transfer.open("/var/lib/dsh-relay/bootstrap.json", "rb") as source:
                    sys.stdout.buffer.write(source.read())
            return 0

        if options.mode == "clear-bootstrap":
            with connection.open_sftp() as transfer:
                try:
                    transfer.remove("/var/lib/dsh-relay/bootstrap.json")
                except FileNotFoundError:
                    pass
            return 0

        if options.mode == "pair":
            if not options.desktop_id or not re.fullmatch(r"[\w._-]{1,128}", options.desktop_id, re.ASCII):
                parser.error("A valid desktop ID is required.")
            command = f"""
                set -e
                cd /var/lib/dsh-relay
                scratch=$(mktemp -d -p .)
                trap 'rm -f "$scratch/code.json"; rmdir "$scratch"' EXIT
                chown dsh-relay:dsh-relay "$scratch"
                runuser -u dsh-relay -- env DSH_RELAY_STATE=/var/lib/dsh-relay/state.json \
                    /opt/dsh-relay/dsh-relay code --desktop-id {options.desktop_id} \
                    --output "$scratch/code.json" --ttl 1h >/dev/null
                cat "$scratch/code.json"
            """
            _, stdout, stderr = connection.exec_command(command)
            response = stdout.read()
            if stdout.channel.recv_exit_status() != 0:
                sys.stderr.buffer.write(stderr.read())
                return 1
            sys.stdout.buffer.write(response)
            return 0

        if not options.script or not options.script.is_file():
            parser.error("An existing script is required.")
        status = run(connection, f"install -d -m 0755 {REMOTE_DIR}")
        if status:
            return status
        if options.mode == "deploy":
            if not options.binary or not options.binary.is_file():
                parser.error("An existing Linux binary is required.")
            with connection.open_sftp() as transfer:
                transfer.put(str(options.binary), f"{REMOTE_DIR}/dsh-relay.incoming")

        with connection.open_sftp() as transfer:
            upload = f"{REMOTE_DIR}/.setup-script.incoming"
            with transfer.open(upload, "wb") as destination:
                # The remote shell expects LF regardless of this machine's Git settings.
                destination.write(options.script.read_bytes().replace(b"\r\n", b"\n"))
            transfer.chmod(upload, 0o600)

        flags = " --enable-invites" if options.enable_invites else ""
        return run(connection, f"/bin/bash -n {upload} && /bin/bash {upload}{flags}; result=$?; rm -f {upload}; exit \"$result\"", admin_digest)


if __name__ == "__main__":
    raise SystemExit(main())
