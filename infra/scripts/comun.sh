# shellcheck shell=bash
# Funciones compartidas por los scripts de operación. Se carga con: source "$(dirname "$0")/comun.sh"
# -E: la trampa ERR (vuelta atrás de desplegar.sh) también salta si falla algo dentro de una función.
set -Eeuo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENTORNO="${1:?Indica el entorno: produccion o staging}"
[[ "$ENTORNO" == produccion || "$ENTORNO" == staging ]] || { echo "Entorno desconocido: $ENTORNO" >&2; exit 2; }
# Secretos de este entorno, en el ordenador de quien despliega (nunca en el repositorio). Ver docs/DESPLIEGUE.md.
SECRETOS="${CLINICSUITE_SECRETOS:-$HOME/.clinicsuite}/$ENTORNO"
[[ -d "$SECRETOS" ]] || { echo "Falta la carpeta de secretos $SECRETOS (docs/DESPLIEGUE.md, paso 4)" >&2; exit 2; }

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
remoto() { local ip="$1"; shift; ssh "${SSH_OPTS[@]}" "ubuntu@$ip" "$@"; }
copiar() { scp -q "${SSH_OPTS[@]}" "$2" "ubuntu@$1:/tmp/$(basename "$3")" && remoto "$1" "sudo install -m ${4:-0600} -o root -g root /tmp/$(basename "$3") $3 && rm -f /tmp/$(basename "$3")"; }
salida() { terraform -chdir="$RAIZ/infra/terraform/$ENTORNO" output -json | jq -r "$1"; }
paso() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }
# La imagen está en un registro privado (GitHub): cada máquina entra con un token de SOLO lectura.
login_registro() {
  [[ -f "$SECRETOS/ghcr.token" ]] || { echo "Falta $SECRETOS/ghcr.token (token de GitHub con read:packages)" >&2; exit 2; }
  remoto "$1" "sudo docker login ghcr.io -u annablanca1723 --password-stdin >/dev/null" < "$SECRETOS/ghcr.token"
}
# El commit se mete en órdenes remotas: solo se acepta un hash de git.
validar_commit() { [[ "${1:-}" =~ ^[0-9a-f]{7,40}$ ]] || { echo "Commit no válido: «${1:-}» (hash de git, 7-40 caracteres hexadecimales)" >&2; exit 2; }; printf '%s' "$1"; }
