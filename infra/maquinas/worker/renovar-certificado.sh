#!/usr/bin/env bash
# Pide o renueva el certificado TLS con Let's Encrypt (reto DNS-01 en el DNS de Exoscale) y lo entrega a
# los servidores web. Corre SOLO en el worker, que no tiene entradas públicas: la clave de DNS nunca está
# en los servidores expuestos a internet (revisión PR 18, B1). Un solo certificado para todos los servidores
# (sin chocar con el límite de Let's Encrypt al recrear máquinas).
# Lo instala configurar-worker.sh; lo ejecuta renovar-certificado.timer cada día.
set -euo pipefail
source /etc/clinicsuite/entorno.env          # DOMINIO, EMAIL_AVISOS
CERTS=/etc/clinicsuite/certs
LEGO=goacme/lego:v4.21.0
umask 077
accion=run
[[ -f "$CERTS/certificates/$DOMINIO.crt" ]] && accion="renew --days 30"
# shellcheck disable=SC2086 # $accion son dos palabras a propósito
docker run --rm --env-file /etc/clinicsuite/certificados.env -v "$CERTS:/certs" "$LEGO" \
  --accept-tos --email "$EMAIL_AVISOS" --dns exoscale --domains "$DOMINIO" --path /certs $accion

# Entrega a cada servidor web. La clave SSH solo puede ejecutar recibir-certificado.sh allí.
fallos=0
while read -r ip; do
  [[ -n "$ip" ]] || continue
  if tar -C "$CERTS/certificates" -cf - "$DOMINIO.crt" "$DOMINIO.key" \
      | ssh -i /etc/clinicsuite/id_certificados -o BatchMode=yes -o ConnectTimeout=10 \
            -o StrictHostKeyChecking=accept-new "ubuntu@$ip" recibir; then
    echo "✓ certificado entregado a $ip"
  else
    echo "✖ no se pudo entregar el certificado a $ip" >&2; fallos=$((fallos+1))
  fi
done < /etc/clinicsuite/webs.txt
caduca=$(date -d "$(openssl x509 -enddate -noout -in "$CERTS/certificates/$DOMINIO.crt" | cut -d= -f2)" +%s)
echo "clinicsuite_certificado_caduca_timestamp $caduca" > /var/lib/prometheus/node-exporter/clinicsuite_certificado.prom
(( fallos == 0 ))
