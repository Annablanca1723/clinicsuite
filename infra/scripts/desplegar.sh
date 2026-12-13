#!/usr/bin/env bash
# Despliegue escalonado sin cortes (auditoría O1). Uso:
#   infra/scripts/desplegar.sh <produccion|staging> <commit> [--sin-migrar]
# 1. Migraciones (antes, y compatibles con la versión que sigue en marcha).
# 2. Servidor a servidor: se descarga la imagen, se retira del balanceador (health 503), terminan las
#    peticiones en curso, se cambia la versión, se comprueba que responde y vuelve al balanceador.
# Si un servidor no arranca, el script para y el resto sigue con la versión anterior.
# Volver atrás: infra/scripts/desplegar.sh <entorno> "$(cat ~/.clinicsuite/<entorno>/version-anterior)" --sin-migrar
source "$(dirname "$0")/comun.sh"
COMMIT="${2:?Indica el commit (etiqueta de la imagen)}"
[[ "${3:-}" == --sin-migrar ]] || "$(dirname "$0")/migrar.sh" "$ENTORNO" "$COMMIT"

mapfile -t WEBS < <(salida '.ips_web.value[]')
DOMINIO="$(salida .dominio.value)"
ESPERA_BALANCEADOR=20 # el NLB mira cada 5 s y retira tras 2 fallos: con 20 s sobra

for ip in "${WEBS[@]}"; do
  paso "Servidor $ip"
  copiar "$ip" "$SECRETOS/secrets.env" /etc/clinicsuite/secrets.env
  login_registro "$ip"
  actual=$(remoto "$ip" "sudo cat /etc/clinicsuite/version.env 2>/dev/null | sed 's/^VERSION=//'" || true)
  remoto "$ip" "source /etc/clinicsuite/entorno.env && sudo docker pull -q \$IMAGEN:$COMMIT"
  if remoto "$ip" "sudo docker compose -p clinicsuite ps web --status running -q | grep -q ."; then
    remoto "$ip" "sudo docker compose -p clinicsuite exec -T web touch /tmp/clinicsuite-drain"
    echo "  retirado del balanceador; esperando $ESPERA_BALANCEADOR s a que terminen las peticiones…"
    sleep "$ESPERA_BALANCEADOR"
  fi
  remoto "$ip" "echo VERSION=$COMMIT | sudo tee /etc/clinicsuite/version.env >/dev/null && cd /opt/clinicsuite && sudo docker compose --env-file /etc/clinicsuite/entorno.env --env-file /etc/clinicsuite/version.env up -d --remove-orphans"
  ok=""
  for _ in $(seq 1 30); do
    if remoto "$ip" "curl -fsS --max-time 3 --resolve $DOMINIO:443:127.0.0.1 https://$DOMINIO/api/health" >/dev/null 2>&1; then ok=1; break; fi
    sleep 2
  done
  if [[ -z "$ok" ]]; then
    echo "✖ $ip no responde con la versión $COMMIT. Paro aquí: los demás siguen con la anterior." >&2
    echo "  Volver atrás este servidor: infra/scripts/desplegar.sh $ENTORNO ${actual:-<commit anterior>} --sin-migrar" >&2
    exit 1
  fi
  echo "  ✓ responde; esperando a que el balanceador lo vuelva a usar…"
  sleep "$ESPERA_BALANCEADOR"
  [[ -n "$actual" && "$actual" != "$COMMIT" ]] && echo "$actual" > "$SECRETOS/version-anterior"
done
echo "$COMMIT" > "$SECRETOS/version-actual"
paso "✓ Versión $COMMIT en ${#WEBS[@]} servidores"
