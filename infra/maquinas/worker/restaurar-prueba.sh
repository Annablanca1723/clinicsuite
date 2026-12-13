#!/usr/bin/env bash
# Restauración de PRUEBA semanal (auditoría O3: «una copia que nunca se ha restaurado no cuenta»).
# Descarga la última copia DIARIA del otro proveedor, la descifra, la restaura en un PostgreSQL 16 desechable
# en esta misma máquina y comprueba:
#   - que pg_restore termina sin errores,
#   - que cada tabla tiene exactamente las filas del manifiesto (misma instantánea que el volcado),
#   - que siguen los triggers que protegen consentimientos y facturas.
# Al terminar, borra la base restaurada y los ficheros descifrados. Nunca sale nada de la máquina.
set -euo pipefail
set -a; source /etc/clinicsuite/copias.env; set +a   # RCLONE_DESTINO_DIARIA, RCLONE_CONFIG_*, LATIDO_RESTAURACION_URL
RCLONE_DESTINO="$RCLONE_DESTINO_DIARIA"
CLAVE=/etc/clinicsuite/copias-clave.txt   # identidad age (0600)
DIR=$(mktemp -d /var/lib/clinicsuite/copias/restauracion.XXXX)
PG=clinicsuite-restauracion
limpiar() { docker rm -f "$PG" >/dev/null 2>&1 || true; rm -rf "$DIR"; }
trap limpiar EXIT
umask 077
inicio=$(date +%s)

ultima=$(rclone lsf "$RCLONE_DESTINO" --include "*.dump.age" | sort | tail -1)
[[ -n "$ultima" ]] || { echo "No hay copias en $RCLONE_DESTINO" >&2; exit 1; }
base="${ultima%.dump.age}"
for f in dump.age filas.tsv.age sha256; do rclone copyto "$RCLONE_DESTINO/$base.$f" "$DIR/$base.$f"; done
[[ "$(sha256sum "$DIR/$base.dump.age" | cut -d' ' -f1)" == "$(cat "$DIR/$base.sha256")" ]] || { echo "Huella distinta: copia alterada" >&2; exit 1; }
age --decrypt --identity "$CLAVE" --output "$DIR/dump" "$DIR/$base.dump.age"
age --decrypt --identity "$CLAVE" --output "$DIR/filas.tsv" "$DIR/$base.filas.tsv.age"

docker run -d --name "$PG" --network none -e POSTGRES_PASSWORD=desechable -e POSTGRES_DB=restaurada \
  -v "$DIR:/copia:ro" postgres:16 >/dev/null
for _ in $(seq 1 60); do docker exec "$PG" pg_isready -U postgres -q && break; sleep 1; done
docker exec "$PG" psql -U postgres -d restaurada -qc "CREATE EXTENSION IF NOT EXISTS btree_gist"
docker exec "$PG" pg_restore -U postgres -d restaurada --no-owner --no-privileges --exit-on-error /copia/dump

fallos=0
while IFS=$'\t' read -r tabla esperado; do
  real=$(docker exec "$PG" psql -U postgres -d restaurada -tAc "SELECT count(*) FROM public.\"$tabla\"")
  # Recuento y volcado son de la misma instantánea: tiene que coincidir exactamente.
  if (( real != esperado )); then echo "✖ $tabla: $real filas, esperadas $esperado"; fallos=$((fallos+1)); fi
done < "$DIR/filas.tsv"
triggers=$(docker exec "$PG" psql -U postgres -d restaurada -tAc "SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN ('\"Consent\"','\"Invoice\"','\"InjectionRecord\"')")
(( triggers > 0 )) || { echo "✖ Faltan los triggers de protección"; fallos=$((fallos+1)); }
(( fallos == 0 )) || exit 1

dur=$(( $(date +%s) - inicio ))
{
  echo "clinicsuite_restauracion_ultima_ok_timestamp $(date +%s)"
  echo "clinicsuite_restauracion_duracion_segundos $dur"
} > /var/lib/prometheus/node-exporter/clinicsuite_restauracion.prom.tmp
mv /var/lib/prometheus/node-exporter/clinicsuite_restauracion.prom.tmp /var/lib/prometheus/node-exporter/clinicsuite_restauracion.prom
if [[ -n "${LATIDO_RESTAURACION_URL:-}" ]]; then curl -fsS --max-time 10 --retry 3 "$LATIDO_RESTAURACION_URL" >/dev/null || true; fi
echo "✓ Restauración de prueba de $base correcta en $dur s"
