#!/usr/bin/env bash
# Pide o renueva el certificado TLS con Let's Encrypt (reto DNS-01 en el DNS de Exoscale).
# Lo ejecuta cloud-init la primera vez y después renovar-certificado.timer cada día.
set -euo pipefail
source /etc/clinicsuite/entorno.env
CERTS=/etc/clinicsuite/certs
accion=run
[[ -f "$CERTS/certificates/$DOMINIO.crt" ]] && accion="renew --days 30"
antes=$(sha256sum "$CERTS/certificates/$DOMINIO.crt" 2>/dev/null || true)
docker run --rm --env-file /etc/clinicsuite/certificados.env -v "$CERTS:/certs" goacme/lego:latest \
  --accept-tos --email "$EMAIL_AVISOS" --dns exoscale --domains "$DOMINIO" --path /certs $accion
chmod -R go-rwx "$CERTS"
despues=$(sha256sum "$CERTS/certificates/$DOMINIO.crt")
if [[ "$antes" != "$despues" ]] && docker compose -p clinicsuite ps caddy --status running -q 2>/dev/null | grep -q .; then
  docker compose -p clinicsuite exec -T caddy caddy reload --config /etc/caddy/Caddyfile
fi
