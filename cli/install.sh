#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target="darwin-arm64" ;;
  Darwin-x86_64) target="darwin-x64" ;;
  Linux-x86_64) target="linux-x64" ;;
  Linux-aarch64 | Linux-arm64) target="linux-arm64" ;;
  *)
    echo "unsupported platform: $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac

./build.sh

bin_dir="${FOCUSCODE_BIN:-$HOME/.local/bin}"
mkdir -p "$bin_dir"
install -m 755 "dist/focuscode-${target}" "$bin_dir/focuscode"

echo
echo "installed $bin_dir/focuscode"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "add $bin_dir to PATH: export PATH=\"$bin_dir:\$PATH\"" ;;
esac
"$bin_dir/focuscode" --version
