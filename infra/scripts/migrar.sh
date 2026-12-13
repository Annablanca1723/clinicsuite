#!/usr/bin/env bash
# Aplica las migraciones pendientes ANTES de desplegar la versión nueva (auditoría O2).
# Uso: infra/scripts/migrar.sh <produccion|staging> <commit>
# Se ejecuta en el worker (la base solo acepta conexiones de las máquinas del entorno) con el rol dueño.
source "$(dirname "$0")/comun.sh"
COMMIT="${2:?Indica el commit (etiqueta de la imagen)}"
WORKER="$(salida .ip_worker.value)"
IMAGEN="$(salida '.imagen.value // "ghcr.io/annablanca1723/clinicsuite"')"
copiar "$WORKER" "$SECRETOS/owner.url" /etc/clinicsuite/owner.url
login_registro "$WORKER"

paso "Migraciones pendientes"
remoto "$WORKER" "sudo sh -c 'docker run --rm -e DATABASE_URL=\"\$(cat /etc/clinicsuite/owner.url)\" $IMAGEN-migraciones:$COMMIT npx prisma migrate status'" || true

# PR 17 (concurrencia): con solapes previos la migración fallaría y bloquearía los despliegues siguientes.
sql() { copiar "$WORKER" "$RAIZ/infra/sql/$1" "/etc/clinicsuite/$1" 0644; remoto "$WORKER" "sudo sh -c 'psql \"\$(cat /etc/clinicsuite/owner.url)\" -X -tA -F \" | \" -f /etc/clinicsuite/$1'"; }
if [[ "$(sql concurrencia-pendiente.sql)" == t ]]; then
  paso "Comprobación obligatoria de citas solapadas (PR 17)"
  filas="$(sql solapes-citas.sql)"
  if [[ -n "$filas" ]]; then
    echo "$filas"
    echo "✖ Hay citas solapadas. Anula a mano la que sobre en cada pareja y repite. No se ha migrado nada." >&2
    exit 1
  fi
  echo "✓ Sin solapes"
fi

paso "Aplicar migraciones"
remoto "$WORKER" "sudo sh -c 'docker run --rm -e DATABASE_URL=\"\$(cat /etc/clinicsuite/owner.url)\" $IMAGEN-migraciones:$COMMIT'"
cat <<'AVISO'
✓ Migraciones aplicadas.
Si una migración falla, Prisma la marca como fallida (P3009) y bloquea las siguientes. Tras corregir la causa:
  npx prisma migrate resolve --rolled-back <nombre_de_la_migración>   (con el rol dueño, desde el worker)
AVISO
