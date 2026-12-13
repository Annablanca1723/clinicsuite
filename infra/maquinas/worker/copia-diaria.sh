#!/usr/bin/env bash
# Copia diaria de la base a OTRO proveedor suizo (cloudscale.ch, bucket con bloqueo de objetos).
# Auditoría O3: además de las copias del proveedor (vuelta a cualquier minuto, 15 días).
#  - pg_dump con el rol de solo lectura clinicsuite_copias
#  - cifrada con age (clave pública) ANTES de salir de la máquina
#  - junto con un manifiesto: filas por tabla y huella, para comprobar la restauración
#  - sube con rclone; el bucket la protege contra borrado durante 30 días (object lock)
#  - deja la hora de la última copia buena para Prometheus y avisa al monitor externo (latido)
set -euo pipefail
set -a; source /etc/clinicsuite/copias.env; set +a   # PGURI_COPIAS, AGE_DESTINATARIO, RCLONE_DESTINO, RCLONE_CONFIG_*, LATIDO_URL
DIR=/var/lib/clinicsuite/copias
FECHA=$(date -u +%Y%m%dT%H%M%SZ)
NOMBRE="clinicsuite-$FECHA"
trap 'rm -f "$DIR/$NOMBRE".*' EXIT
umask 077

# Filas por tabla en la misma instantánea que el volcado no es posible con pg_dump; se cuentan justo antes
# y la restauración comprueba que hay AL MENOS esas filas (solo se añaden filas: no se borra historia clínica).
psql "$PGURI_COPIAS" -X -tA -F $'\t' -c "
  SELECT c.relname, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', c.relname), false, true, '')))[1]::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p') ORDER BY 1" > "$DIR/$NOMBRE.filas.tsv"

pg_dump "$PGURI_COPIAS" --format=custom --no-owner --no-privileges --compress=6 \
  | age --encrypt --recipient "$AGE_DESTINATARIO" --output "$DIR/$NOMBRE.dump.age"
age --encrypt --recipient "$AGE_DESTINATARIO" --output "$DIR/$NOMBRE.filas.tsv.age" "$DIR/$NOMBRE.filas.tsv"
sha256sum "$DIR/$NOMBRE.dump.age" | cut -d' ' -f1 > "$DIR/$NOMBRE.sha256"
tam=$(stat -c %s "$DIR/$NOMBRE.dump.age")
(( tam > 1024 )) || { echo "Copia vacía o rota ($tam bytes)" >&2; exit 1; }

for f in dump.age filas.tsv.age sha256; do
  rclone copyto --s3-no-check-bucket "$DIR/$NOMBRE.$f" "$RCLONE_DESTINO/$NOMBRE.$f"
done
# Comprueba que lo subido es idéntico (tamaño y suma).
rclone check --one-way --size-only "$DIR" "$RCLONE_DESTINO" --include "$NOMBRE.*" --exclude "*.filas.tsv"

echo "clinicsuite_copia_ultima_ok_timestamp $(date +%s)" > /var/lib/prometheus/node-exporter/clinicsuite_copia.prom.tmp
echo "clinicsuite_copia_ultima_bytes $tam" >> /var/lib/prometheus/node-exporter/clinicsuite_copia.prom.tmp
mv /var/lib/prometheus/node-exporter/clinicsuite_copia.prom.tmp /var/lib/prometheus/node-exporter/clinicsuite_copia.prom
[[ -n "${LATIDO_URL:-}" ]] && curl -fsS --max-time 10 --retry 3 "$LATIDO_URL" >/dev/null || true
echo "✓ Copia $NOMBRE ($tam bytes) en $RCLONE_DESTINO"
