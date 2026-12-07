#!/bin/bash
# Bring up the headers-double topology (see docker-compose.yml) and provision
# the origin jellyfin. Idempotent; safe to re-run.
#
#   bash setup/headers-double/up.sh
#
# After it succeeds:
#   - https://jellyfin.test:8443 is the edge (302/403 without headers,
#     full Jellyfin behind the tunnel with the right header pair)
#   - https://other.test:8443 is the dummy service (its own header pair)
#   - the edge root CA is at setup/headers-double/ca/root.crt
#     (run node specs with NODE_EXTRA_CA_CERTS pointing at it)
#   - /etc/hosts resolves jellyfin.test/other.test/login.test -> 127.0.0.1
set -e
HERE="$(cd "$(dirname "$0")" && pwd -P)"
REPO="$(cd "$HERE/../.." && pwd -P)"
DC="docker compose -f $HERE/docker-compose.yml"

# EDGE_IMPL=caddy (default) | envoy selects the edge variant. Only one edge
# at a time publishes 8443; the other is explicitly stopped here. The envoy
# edge additionally models Cloudflare's idle disconnect on websockets
# (stream_idle_timeout fires on hijacked streams; caddy's idle timeout does
# not), and needs the generated TLS material (gen-certs.sh).
EDGE_IMPL="${EDGE_IMPL:-caddy}"

# 1. hosts entries (idempotent, marked).
for host in jellyfin.test other.test login.test; do
  if ! grep -q "127.0.0.1[[:space:]].*$host" /etc/hosts; then
    echo "127.0.0.1 $host # headers-double" | sudo tee -a /etc/hosts >/dev/null
  fi
done

# 2. start the topology. Only the selected edge variant runs (compose
# profiles): stop the other edge first so 8443 is never double-published.
if [ "$EDGE_IMPL" = envoy ]; then
  $DC --profile caddy stop edge >/dev/null 2>&1 || true
  bash "$HERE/gen-certs.sh"
else
  $DC --profile envoy stop edge-envoy >/dev/null 2>&1 || true
fi
$DC --profile "$EDGE_IMPL" up -d --quiet-pull

# 3. wait for the origin jellyfin (from inside origin-net: no published ports).
# Gate on a Startup/ endpoint, not just /System/Info/Public: Kestrel answers
# the info route a few seconds BEFORE the MVC controllers register, and a
# wizard POST raced against that window 404s and breaks provisioning.
echo -n "waiting for origin jellyfin"
for i in $(seq 1 60); do
  if docker run --rm --network headers-double_origin \
      node:24-alpine node -e "fetch('http://jellyfin:8096/Startup/User',{headers:{Authorization:'MediaBrowser Client=\"qa\", Device=\"d\", DeviceId=\"d1\", Version=\"1\"'}}).then(r=>process.exit(r.status===200||r.status===401?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    echo " ok"; break
  fi
  echo -n .; sleep 2
  [ "$i" = 60 ] && { echo " TIMEOUT"; exit 1; }
done

# 4. seed the media volume from the main server's data dir (longvideo.mp4).
LONG="$REPO/jellyfin-data/media/longvideo.mp4"
if [ -f "$LONG" ]; then
  JF_ID=$($DC ps -q jellyfin)
  if ! docker exec "$JF_ID" test -f /media/longvideo.mp4 2>/dev/null; then
    docker cp "$LONG" "$JF_ID:/media/longvideo.mp4"
    echo "seeded /media/longvideo.mp4"
  fi
else
  echo "WARNING: $LONG missing - run setup/media-setup.sh first for playback tests" >&2
fi

# 5. provision: wizard, Movies library, scan (mirrors setup/setup-server.sh).
cat > "$HERE/.provision.mjs" <<'EOF'
const BASE = 'http://jellyfin:8096';
const AUTH = 'MediaBrowser Client="qa-setup", Device="setup", DeviceId="hd-setup", Version="1.0"';
const j = async (path, opts = {}) => {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const info = await j('/System/Info/Public');
if (!info.body?.StartupWizardCompleted) {
  await j('/Startup/User', { method: 'POST', headers: { Authorization: AUTH }, body: JSON.stringify({ Name: 'admin', Password: 'adminadmin' }) });
  await j('/Startup/CompleteWizard', { method: 'POST', headers: { Authorization: AUTH } });
  console.log('wizard complete');
}
const auth = await j('/Users/AuthenticateByName', {
  method: 'POST',
  headers: { Authorization: AUTH },
  body: JSON.stringify({ Username: 'admin', Pw: 'adminadmin' })
});
const token = auth.body?.AccessToken;
if (!token) throw new Error('provision auth failed: ' + auth.status);
const h = { Authorization: `MediaBrowser Token="${token}", Client="qa-setup", Device="setup", DeviceId="hd-setup", Version="1.0"` };
const libs = await j('/Library/VirtualFolders', { headers: h });
if (!JSON.stringify(libs.body).includes('"Movies"')) {
  await j('/Library/VirtualFolders?name=Movies&collectionType=movies&paths=/media&refresh=true', { method: 'POST', headers: h });
  console.log('library Movies created');
}
await j('/Library/Refresh', { method: 'POST', headers: h });
for (let i = 0; i < 30; i++) {
  const items = await j('/Items?recursive=true&includeItemTypes=Movie&limit=1', { headers: h });
  if (items.body?.TotalRecordCount > 0) { console.log('media indexed:', items.body.TotalRecordCount); process.exit(0); }
  await new Promise(r => setTimeout(r, 2000));
}
throw new Error('no media indexed');
EOF
docker run --rm --network headers-double_origin \
  -v "$HERE/.provision.mjs:/provision.mjs:ro" node:24-alpine node /provision.mjs
rm -f "$HERE/.provision.mjs"

# 6. export the edge CA for the test clients. Caddy self-signs at runtime
# (path differs across caddy versions: .../authorities/root/root.crt vs
# .../authorities/local/root.crt); the envoy edge uses the CA generated by
# gen-certs.sh, which already wrote it to ca/root.crt.
mkdir -p "$HERE/ca"
if [ "$EDGE_IMPL" = envoy ]; then
  [ -f "$HERE/ca/root.crt" ] || { echo "envoy CA missing - gen-certs.sh failed" >&2; exit 1; }
else
  EDGE_ID=$($DC --profile "$EDGE_IMPL" ps -q edge)
  for CA_PATH in /data/caddy/pki/authorities/local/root.crt /data/caddy/pki/authorities/root/root.crt; do
    if docker exec "$EDGE_ID" test -f "$CA_PATH" 2>/dev/null; then
      docker cp "$EDGE_ID:$CA_PATH" "$HERE/ca/root.crt"
      break
    fi
  done
  [ -f "$HERE/ca/root.crt" ] || { echo "could not locate caddy root CA" >&2; exit 1; }
fi
echo "CA at $HERE/ca/root.crt"

# 7. smoke check through the edge.
echo -n "edge without headers (expect 302): "
curl -s -o /dev/null -w '%{http_code} -> %{redirect_url}\n' --cacert "$HERE/ca/root.crt" https://jellyfin.test:8443/System/Info/Public
echo -n "edge with headers (expect 200): "
curl -s -o /dev/null -w '%{http_code}\n' --cacert "$HERE/ca/root.crt" \
  -H 'CF-Access-Client-Id: qa-client-id' -H 'CF-Access-Client-Secret: qa-client-secret' \
  https://jellyfin.test:8443/System/Info/Public
echo "headers-double up."
