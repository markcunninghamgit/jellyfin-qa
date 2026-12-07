#!/bin/bash
# Generate the TLS material for the envoy edge variant.
#
# Caddy self-signs (`tls internal`) and exports its CA at runtime; Envoy does
# not, so the envoy edge needs a locally generated CA + server cert covering
# all three test hosts (SANs: jellyfin.test, other.test, login.test). The CA
# is copied to ca/root.crt so the spec's NODE_EXTRA_CA_CERTS flow is
# IDENTICAL for both edges.
#
# Idempotent: existing certs are reused. Output goes to certs/ (gitignored).
set -e
HERE="$(cd "$(dirname "$0")" && pwd -P)"
CERTS="$HERE/certs"
mkdir -p "$CERTS" "$HERE/ca"

if [ -f "$CERTS/ca.crt" ] && [ -f "$CERTS/ca.key" ] \
   && [ -f "$CERTS/edge.crt" ] && [ -f "$CERTS/edge.key" ]; then
  echo "edge certs already present"
else
  echo "generating local CA + server cert (SANs: jellyfin.test other.test login.test)"
  rm -f "$CERTS"/ca.crt "$CERTS"/ca.key "$CERTS"/ca.srl \
        "$CERTS"/edge.crt "$CERTS"/edge.key "$CERTS"/edge.csr
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=headers-double local CA" \
    -keyout "$CERTS/ca.key" -out "$CERTS/ca.crt" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes \
    -subj "/CN=jellyfin.test" \
    -keyout "$CERTS/edge.key" -out "$CERTS/edge.csr" 2>/dev/null
  printf 'subjectAltName=DNS:jellyfin.test,DNS:other.test,DNS:login.test\n' \
    > "$CERTS/san.ext"
  openssl x509 -req -in "$CERTS/edge.csr" \
    -CA "$CERTS/ca.crt" -CAkey "$CERTS/ca.key" -CAcreateserial \
    -days 825 -extfile "$CERTS/san.ext" -out "$CERTS/edge.crt" 2>/dev/null
fi

# The spec (and curl smoke checks) trust exactly this path.
cp "$CERTS/ca.crt" "$HERE/ca/root.crt"
echo "CA at $HERE/ca/root.crt"
