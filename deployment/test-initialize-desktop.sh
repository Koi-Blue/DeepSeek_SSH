#!/bin/bash
set -euo pipefail

setup=$(dirname -- "$0")/initialize-desktop.sh
export HOME
HOME=$(mktemp -d)
source_file="$HOME/downloaded setup.json"
directory=$HOME/.deepseek-ssh
target=$directory/desktop.json
trap 'rm -f -- "$source_file" "$target"; rmdir -- "$directory" "$HOME"' EXIT

token=example-deployment-token
printf '{"relayUrl":"http://relay.example","desktopToken":"%s"}' "$token" > "$source_file"
if output=$(bash "$setup" "$source_file" 2>&1); then exit 1; fi
[[ $output != *"$token"* && ! -e $target ]]

printf '\xef\xbb\xbf{"relayUrl":"https://relay.example","desktopToken":"%s"}' "$token" > "$source_file"
output=$(bash "$setup" "$source_file" 2>&1) || { echo "$output" >&2; exit 1; }
[[ $output != *"$token"* ]]
cmp "$source_file" "$target"
printf '{}' > "$source_file"
bash "$setup" "$source_file"
grep -qF "$token" "$target"

if [[ $(uname -s) == Linux ]]; then
    [[ $(stat -c %a "$directory") == 700 && $(stat -c %a "$target") == 600 ]]
    rm -- "$target"
    ln -s -- "$source_file" "$target"
    if bash "$setup" "$source_file" 2>/dev/null; then exit 1; fi
fi
echo 'Desktop setup checks passed.'
