#!/usr/bin/env bash
# Despliegue escalonado sin cortes (auditoría O1). Uso:
#   infra/scripts/desplegar.sh <produccion|staging> <commit> [--sin-migrar]
# 1. Migraciones (antes, y compatibles con la versión que sigue en marcha).
# 2. Servidor a servidor: configuración y certificado al día, imagen descargada, retirada del balanceador
#    (health 503), espera a que terminen las peticiones, versión nueva, comprobación y vuelta al balanceador.
# Si un servidor no arranca con la versión nueva, se le vuelve a poner la anterior y el script para: el resto
# sigue con la anterior.
# Volver atrás: infra/scripts/desplegar.sh <entorno> "$(cat ~/.clinicsuite/<entorno>/version-anterior)" --sin-migrar
source "$(dirname "$0")/comun.sh"
COMMIT="$(validar_commit "${2:-}")"
M="$RAIZ/infra/maquinas/web"
S="$SECRETOS/secrets.env"

# --- Candados antes de tocar nada ---
# Secreto médico (revisión PR 18, B5): en producción la clave de datos clínicos NO puede estar en disco en
# Exoscale. Se quita este candado en la PR que lee la clave de un KMS de otro proveedor suizo.
if [[ "$ENTORNO" == produccion ]]; then
  if grep -q '^CLINICAL_DATA_KEY=' "$S" || ! grep -qx 'CLINICAL_KEY_SOURCE=kms-externo' "$S"; then
    echo "✖ Producción bloqueada: la clave de datos clínicos tiene que venir de un KMS de otro proveedor suizo" >&2
    echo "  (CLINICAL_KEY_SOURCE=kms-externo y sin CLINICAL_DATA_KEY en secrets.env). Ver docs/DESPLIEGUE.md §3 y §10." >&2
    exit 2
  fi
fi

mapfile -t WEBS < <(salida '.ips_web.value[]')
# Acceso al bucket de ficheros (solo a ESE bucket: rol app_ficheros). Nunca se escribe en disco local.
almacen_env() {
  local ep; ep="$(salida .endpoint_ficheros.value)"
  local zona="${ep#https://sos-}"; zona="${zona%.exo.io}"
  printf 'S3_ENDPOINT=%s\nS3_REGION=%s\nS3_BUCKET=%s\nS3_ACCESS_KEY_ID=%s\nS3_SECRET_ACCESS_KEY=%s\n' \
    "$ep" "$zona" "$(salida .bucket_ficheros.value)" "$(salida .ficheros_clave.value)" "$(salida .ficheros_secreto.value)"
}
ALMACEN="$(almacen_env)"
if grep -qE '=(null)?$' <<<"$ALMACEN"; then echo "✖ Faltan datos del bucket de ficheros en terraform output" >&2; exit 2; fi
WORKER="$(salida .ip_worker.value)"
DOMINIO="$(salida .dominio.value)"
CLAVE_CERT="$(remoto "$WORKER" "sudo cat /etc/clinicsuite/id_certificados.pub" 2>/dev/null)" \
  || { echo "✖ El worker no está preparado: ejecuta antes infra/scripts/configurar-worker.sh $ENTORNO" >&2; exit 2; }
printf '%s\n' "${WEBS[@]}" | remoto "$WORKER" "sudo sh -c 'cat > /etc/clinicsuite/webs.txt'"

[[ "${3:-}" == --sin-migrar ]] || "$(dirname "$0")/migrar.sh" "$ENTORNO" "$COMMIT"

# --- Worker de la aplicación (cola), ANTES que la web: así, cuando la web nueva encole un trabajo nuevo,
# ya hay quien lo entienda. Si no arranca sano, vuelve a la versión anterior y se para el despliegue
# (la web sigue con la suya: los trabajos esperan en la cola).
# Vigilante que reinicia solo los contenedores de la aplicación que están «unhealthy» (web y worker).
vigilante() { # <ip>
  copiar "$1" "$RAIZ/infra/maquinas/comun/reiniciar-colgados.service" /etc/systemd/system/reiniciar-colgados.service 0644
  copiar "$1" "$RAIZ/infra/maquinas/comun/reiniciar-colgados.timer" /etc/systemd/system/reiniciar-colgados.timer 0644
  remoto "$1" "sudo systemctl daemon-reload && sudo systemctl enable --now reiniciar-colgados.timer >/dev/null"
}

desplegar_worker() {
  paso "Worker $WORKER"
  local WM="$RAIZ/infra/maquinas/worker/app" previo
  previo=$(remoto "$WORKER" "sudo cat /etc/clinicsuite/version.env 2>/dev/null | sed 's/^VERSION=//'" || true)
  [[ -z "$previo" || "$previo" =~ ^[0-9a-f]{7,40}$ ]] || previo=""
  # Carpetas del contenedor (usuario node = 1000). Las métricas se enlazan al textfile collector de
  # node_exporter fichero a fichero: el contenedor no puede tocar las de las copias.
  remoto "$WORKER" "sudo mkdir -p /opt/clinicsuite/app /var/lib/clinicsuite/trabajo /var/lib/clinicsuite/metricas-worker \
    && sudo chown 1000:1000 /var/lib/clinicsuite/trabajo /var/lib/clinicsuite/metricas-worker \
    && sudo chmod 0700 /var/lib/clinicsuite/trabajo \
    && sudo ln -sfn /var/lib/clinicsuite/metricas-worker/clinicsuite_cola.prom /var/lib/prometheus/node-exporter/clinicsuite_cola.prom"
  copiar "$WORKER" "$WM/compose.yaml" /opt/clinicsuite/app/compose.yaml 0644
  # El compose exige ENTORNO (fallos simulados: la app no arranca si están encendidos fuera de pruebas).
  remoto "$WORKER" "grep -q '^ENTORNO=' /etc/clinicsuite/entorno.env || echo 'ENTORNO=$ENTORNO' | sudo tee -a /etc/clinicsuite/entorno.env >/dev/null"
  copiar "$WORKER" "$S" /etc/clinicsuite/secrets.env
  printf '%s\n' "$ALMACEN" | remoto "$WORKER" "sudo sh -c 'umask 077; cat > /etc/clinicsuite/almacen.env'"
  login_registro "$WORKER"
  remoto "$WORKER" "sudo docker pull -q $(salida .imagen.value)-worker:$COMMIT >/dev/null"
  local WC="cd /opt/clinicsuite/app && sudo docker compose --env-file /etc/clinicsuite/entorno.env --env-file /etc/clinicsuite/version.env"
  arrancar_worker() { remoto "$WORKER" "echo VERSION=$1 | sudo tee /etc/clinicsuite/version.env >/dev/null && $WC up -d --force-recreate --remove-orphans"; }
  sano_worker() { # hasta 120 s a que el healthcheck diga «healthy» (latido y base de datos)
    for _ in $(seq 1 40); do
      [[ "$(remoto "$WORKER" "sudo docker inspect -f '{{.State.Health.Status}}' clinicsuite-app-worker-1" 2>/dev/null)" == healthy ]] && return 0
      sleep 3
    done
    return 1
  }
  arrancar_worker "$COMMIT"
  if ! sano_worker; then
    echo "✖ El worker no arranca sano con $COMMIT; vuelvo a ${previo:-nada} y paro el despliegue (la web no se toca)." >&2
    [[ -n "$previo" ]] && arrancar_worker "$previo" && sano_worker || echo "  ⚠ El worker sigue caído: salta TrabajosSinWorker. Ver docs/DESPLIEGUE.md §9." >&2
    exit 1
  fi
  echo "  ✓ worker sano"
  vigilante "$WORKER" # después de arrancar: un arranque lento no debe provocar un reinicio
}
desplegar_worker

ESPERA_BALANCEADOR=20 # el NLB mira cada 5 s y retira tras 2 fallos: con 20 s sobra
COMPOSE="cd /opt/clinicsuite && sudo docker compose --env-file /etc/clinicsuite/entorno.env --env-file /etc/clinicsuite/version.env"

levantar() { # <ip> <versión>
  remoto "$1" "echo VERSION=$2 | sudo tee /etc/clinicsuite/version.env >/dev/null && $COMPOSE up -d --force-recreate --remove-orphans"
}
responde() { # <ip>: espera hasta 60 s a que conteste «listo»
  for _ in $(seq 1 30); do
    remoto "$1" "curl -fsS --max-time 3 --resolve $DOMINIO:443:127.0.0.1 https://$DOMINIO/api/health" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

for ip in "${WEBS[@]}"; do
  paso "Servidor $ip"
  actual=$(remoto "$ip" "sudo cat /etc/clinicsuite/version.env 2>/dev/null | sed 's/^VERSION=//'" || true)
  [[ -z "$actual" || "$actual" =~ ^[0-9a-f]{7,40}$ ]] || actual=""

  # Configuración siempre al día (también en máquinas creadas antes de un cambio): revisión PR 18, M2.
  copiar "$ip" "$M/compose.yaml" /opt/clinicsuite/compose.yaml 0644
  copiar "$ip" "$M/Caddyfile" /opt/clinicsuite/Caddyfile 0644
  copiar "$ip" "$M/recibir-certificado.sh" /opt/clinicsuite/recibir-certificado.sh 0755
  vigilante "$ip"
  # El worker puede entregar el certificado, y solo eso.
  printf 'restrict,command="sudo /opt/clinicsuite/recibir-certificado.sh" %s\n' "$CLAVE_CERT" \
    | remoto "$ip" 'l=$(cat); grep -qxF "$l" ~/.ssh/authorized_keys || printf "%s\n" "$l" >> ~/.ssh/authorized_keys'
  remoto "$WORKER" "sudo tar -C /etc/clinicsuite/certs/certificates -cf - $DOMINIO.crt $DOMINIO.key" \
    | remoto "$ip" "sudo /opt/clinicsuite/recibir-certificado.sh"
  copiar "$ip" "$S" /etc/clinicsuite/secrets.env
  printf '%s\n' "$ALMACEN" | remoto "$ip" "sudo sh -c 'umask 077; cat > /etc/clinicsuite/almacen.env'"
  login_registro "$ip"
  remoto "$ip" "sudo docker pull -q $(salida .imagen.value):$COMMIT >/dev/null"

  # A partir de aquí, si algo falla, el servidor vuelve a la versión que tenía (revisión PR 18, M1).
  recuperar() {
    echo "✖ $ip falló con $COMMIT: vuelvo a ponerle ${actual:-nada}…" >&2
    if [[ -n "$actual" ]] && levantar "$ip" "$actual" && responde "$ip"; then
      echo "  $ip sigue con $actual. Los demás no se han tocado." >&2
    else
      echo "  ⚠ $ip no responde: queda fuera del balanceador (salta ServidorWebFuera). Ver docs/DESPLIEGUE.md §9." >&2
    fi
  }
  trap 'recuperar; exit 1' ERR
  if remoto "$ip" "sudo docker compose -p clinicsuite ps web --status running -q | grep -q ."; then
    remoto "$ip" "sudo docker compose -p clinicsuite exec -T web touch /tmp/clinicsuite-drain"
    echo "  retirado del balanceador; esperando $ESPERA_BALANCEADOR s a que terminen las peticiones…"
    sleep "$ESPERA_BALANCEADOR"
  fi
  levantar "$ip" "$COMMIT"   # --force-recreate: contenedor nuevo, sin fichero de drenaje
  responde "$ip"
  trap - ERR
  echo "  ✓ responde; esperando a que el balanceador lo vuelva a usar…"
  sleep "$ESPERA_BALANCEADOR"
  if [[ -n "$actual" && "$actual" != "$COMMIT" ]]; then echo "$actual" > "$SECRETOS/version-anterior"; fi
done
echo "$COMMIT" > "$SECRETOS/version-actual"
paso "✓ Versión $COMMIT en ${#WEBS[@]} servidores"
