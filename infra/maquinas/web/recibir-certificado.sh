#!/usr/bin/env bash
# Recibe el certificado TLS del worker (tar por la entrada estándar) y recarga Caddy.
# Es lo ÚNICO que puede ejecutar la clave SSH del worker en este servidor (authorized_keys con
# restrict,command=…). Comprueba que el certificado es del dominio y que la clave le corresponde.
set -euo pipefail
source /etc/clinicsuite/entorno.env   # DOMINIO
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
umask 077
tar -C "$tmp" --no-same-owner -xf - "$DOMINIO.crt" "$DOMINIO.key"
openssl x509 -noout -checkhost "$DOMINIO" -in "$tmp/$DOMINIO.crt" | grep -q "does match" \
  || { echo "El certificado no es de $DOMINIO" >&2; exit 1; }
[[ "$(openssl x509 -noout -pubkey -in "$tmp/$DOMINIO.crt" | sha256sum)" == "$(openssl pkey -pubout -in "$tmp/$DOMINIO.key" | sha256sum)" ]] \
  || { echo "La clave no corresponde al certificado" >&2; exit 1; }
install -d -m 0700 /etc/clinicsuite/certs/certificates
install -m 0600 "$tmp/$DOMINIO.crt" "$tmp/$DOMINIO.key" /etc/clinicsuite/certs/certificates/
if docker compose -p clinicsuite ps caddy --status running -q 2>/dev/null | grep -q .; then
  docker compose -p clinicsuite exec -T caddy caddy reload --config /etc/caddy/Caddyfile
fi
