#!/bin/bash
# Fetch current frp release binaries into bin/ (docker hub's fatedier/frp is
# stuck at 0.9.0; current releases are github-only). bin/ is gitignored.
set -e
HERE="$(cd "$(dirname "$0")" && pwd -P)"
VER=${FRP_VERSION:-0.61.2}
mkdir -p "$HERE/bin"
if [ -x "$HERE/bin/frps" ] && "$HERE/bin/frps" --version | grep -q "$VER"; then
  echo "frp $VER already present"; exit 0
fi
curl -sL "https://github.com/fatedier/frp/releases/download/v${VER}/frp_${VER}_linux_amd64.tar.gz" -o /tmp/frp.tgz
tar xzf /tmp/frp.tgz -C /tmp
cp "/tmp/frp_${VER}_linux_amd64/frps" "$HERE/bin/frps"
cp "/tmp/frp_${VER}_linux_amd64/frpc" "$HERE/bin/frpc"
chmod +x "$HERE/bin/frps" "$HERE/bin/frpc"
echo "frp $VER installed into $HERE/bin"
