#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p dist

if ! command -v bun >/dev/null 2>&1; then
  echo "bun is required to build focuscode: curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
fi

host_target() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) echo "darwin-arm64" ;;
    Darwin-x86_64) echo "darwin-x64" ;;
    Linux-x86_64) echo "linux-x64" ;;
    Linux-aarch64 | Linux-arm64) echo "linux-arm64" ;;
    *)
      echo "unsupported host: $(uname -s)-$(uname -m)" >&2
      exit 1
      ;;
  esac
}

HOST="$(host_target)"
TARGETS=("$HOST")
if [[ "${1:-}" == "--all" ]]; then
  TARGETS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64)
fi

for target in "${TARGETS[@]}"; do
  echo "building focuscode for bun-${target}..."
  bun build --compile --minify --target="bun-${target}" src/index.ts --outfile "dist/focuscode-${target}"
done

if [[ -f "dist/focuscode-${HOST}" ]]; then
  cp "dist/focuscode-${HOST}" dist/focuscode
  chmod +x dist/focuscode
fi

echo
echo "built:"
for target in "${TARGETS[@]}"; do
  ls -lh "dist/focuscode-${target}" | awk '{print "  " $9 "  " $5}'
done
