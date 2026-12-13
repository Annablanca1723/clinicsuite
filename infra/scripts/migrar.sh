#!/usr/bin/env bash
# Aplica las migraciones pendientes ANTES de desplegar la versión nueva (auditoría O2).
# Uso: infra/scripts/migrar.sh <produccion|staging> <commit>
# Se ejecuta en el worker (la base solo acepta conexiones de las máquinas del entorno) con el rol dueño.
# La credencial del dueño solo está en el worker mientras dura este script, en un fichero 0600, y nunca en la
# línea de órdenes (revisión PR 18, B2): ~/.clinicsuite/<entorno>/owner.env, con DATABASE_URL y PGHOST,
# PGPORT, PGDATABASE, PGUSER, PGPASSWORD, PGSSLMODE (ver docs/DESPLIEGUE.md §3).
source "$(dirname "$0")/comun.sh"
COMMIT="$(validar_commit "${2:-}")"
WORKER="$(salida .ip_worker.value)"
IMAGEN="$(salida .imagen.value)"
OWNER=/etc/clinicsuite/owner.env

borrar_credencial() {
  remoto "$WORKER" "sudo rm -f $OWNER" || echo "⚠ No se pudo borrar $OWNER del worker: bórralo a mano." >&2
}
trap borrar_credencial EXIT
copiar "$WORKER" "$SECRETOS/owner.env" "$OWNER"
login_registro "$WORKER"

# SQL en el worker con la credencial del dueño (por variables de entorno, no por argumentos).
sql() {
  copiar "$WORKER" "$RAIZ/infra/sql/$1" "/etc/clinicsuite/$1" 0644
  remoto "$WORKER" "sudo sh -c 'set -a; . $OWNER; set +a; psql -X -v ON_ERROR_STOP=1 -tA -F \" | \" -f /etc/clinicsuite/$1'"
}
docker_mig() { remoto "$WORKER" "sudo docker run --rm --env-file $OWNER $IMAGEN-migraciones:$COMMIT $*"; }

paso "Migraciones pendientes"
docker_mig npx prisma migrate status || true

# PR 17 (concurrencia): con solapes previos la migración fallaría y bloquearía los despliegues siguientes.
# Si la comprobación no se puede hacer (red, contraseña, base cambiando de nodo), se aborta: nunca se salta
# (revisión PR 18, B3).
pendiente="$(sql concurrencia-pendiente.sql)"
case "$pendiente" in
  t)
    paso "Comprobación obligatoria de citas solapadas (PR 17)"
    filas="$(sql solapes-citas.sql)"
    if [[ -n "$filas" ]]; then
      echo "$filas"
      echo "✖ Hay citas solapadas. Anula a mano la que sobre en cada pareja y repite. No se ha migrado nada." >&2
      exit 1
    fi
    echo "✓ Sin solapes" ;;
  f) ;;
  *) echo "✖ La comprobación de solapes no dio un resultado válido («$pendiente»). No se migra." >&2; exit 1 ;;
esac

paso "Aplicar migraciones"
docker_mig
cat <<'AVISO'
✓ Migraciones aplicadas.
Si una migración falla, Prisma la marca como fallida (P3009) y bloquea las siguientes. Ver docs/DESPLIEGUE.md §6.
AVISO
