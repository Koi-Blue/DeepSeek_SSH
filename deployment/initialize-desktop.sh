#!/bin/bash
# Run as the Linux user who starts DSH. Never put the deployment token in argv.
set -euo pipefail
umask 077

if [[ $# != 1 || ${HOME:-} != /* || ! -f $1 ]]; then
    echo 'Usage: bash deployment/initialize-desktop.sh /path/to/downloaded/desktop.json' >&2
    exit 2
fi

directory=$HOME/.deepseek-ssh
target=$directory/desktop.json
mkdir -p -- "$directory"
if [[ -L $directory || ! -O $directory ]]; then
    echo 'Expected a private directory owned by the current user.' >&2
    exit 1
fi
chmod 0700 -- "$directory"
if [[ -L $target || ( -e $target && ( ! -f $target || ! -O $target ) ) ]]; then
    echo 'Refusing to use an unsafe desktop configuration path.' >&2
    exit 1
fi
if [[ -f $target ]]; then
    chmod 0600 -- "$target"
    echo 'Existing desktop configuration kept.'
    exit 0
fi

temporary=$(mktemp "$directory/.desktop.XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
cat < "$1" > "$temporary"
module=$(dirname -- "$0")/../desktop-link/src/desktop-config.mjs
node --input-type=module - "$module" "$temporary" <<'JS'
import { pathToFileURL } from 'node:url';
const { readConfiguration } = await import(pathToFileURL(process.argv[2]));
const settings = await readConfiguration({ configPath: process.argv[3] }).catch(() => null);
if (!settings) {
    console.error('Invalid desktop configuration. Check the relay URL, deployment token and CA path.');
    process.exit(1);
}
JS

# Publish the validated file atomically, without replacing a concurrent install.
ln -T -- "$temporary" "$target"
echo 'Desktop configuration saved. Sign in from the DSH plugin.'
