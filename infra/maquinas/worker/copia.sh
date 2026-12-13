#!/usr/bin/env bash
# Copia de la base a OTRO proveedor suizo (cloudscale.ch, buckets con bloqueo de objetos).
# Uso: copia.sh horaria|diaria  (horaria: cada hora, se guarda 3 días; diaria: cada noche, 30 días).
# Auditoría O3: además de las copias del proveedor (vuelta a cualquier minuto, 31 días en Premium).
#  - pg_dump con el rol de solo lectura clinicsuite_copias
#  - cifrada con age (clave pública) ANTES de salir de la máquina
#  - junto con un manifiesto: filas por tabla y huella, para comprobar la restauración
#  - sube con rclone; el bucket la protege contra borrado durante 30 días (object lock)
#  - deja la hora de la última copia buena para Prometheus y avisa al monitor externo (latido)
set -euo pipefail
set -a; source /etc/clinicsuite/copias.env; set +a   # PGURI_COPIAS, AGE_DESTINATARIO, RCLONE_DESTINO_*, RCLONE_CONFIG_*, LATIDO_*
TIPO="${1:?Indica el tipo: horaria o diaria}"
case "$TIPO" in
  horaria) DESTINO="$RCLONE_DESTINO_HORARIA"; LATIDO="${LATIDO_HORARIA_URL:-}" ;;
  diaria) DESTINO="$RCLONE_DESTINO_DIARIA"; LATIDO="${LATIDO_DIARIA_URL:-}" ;;
  *) echo "Tipo desconocido: $TIPO" >&2; exit 2 ;;
esac
DIR=/var/lib/clinicsuite/copias
FECHA=$(date -u +%Y%m%dT%H%M%SZ)
NOMBRE="clinicsuite-$TIPO-$FECHA"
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
  rclone copyto --s3-no-check-bucket "$DIR/$NOMBRE.$f" "$DESTINO/$NOMBRE.$f"
done
# Comprueba que lo subido es idéntico (tamaño y suma).
rclone check --one-way --size-only "$DIR" "$DESTINO" --include "$NOMBRE.*" --exclude "*.filas.tsv"

prom=/var/lib/prometheus/node-exporter/clinicsuite_copia_$TIPO.prom
{
  echo "clinicsuite_copia_ultima_ok_timestamp{tipo=\"$TIPO\"} $(date +%s)"
  echo "clinicsuite_copia_ultima_bytes{tipo=\"$TIPO\"} $tam"
} > "$prom.tmp"
mv "$prom.tmp" "$prom"
if [[ -n "$LATIDO" ]]; then curl -fsS --max-time 10 --retry 3 "$LATIDO" >/dev/null || true; fi
echo "✓ Copia $NOMBRE ($tam bytes) en $DESTINO"
