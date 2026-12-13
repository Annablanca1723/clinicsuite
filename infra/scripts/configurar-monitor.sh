#!/usr/bin/env bash
# Instala o actualiza la monitorización del entorno. Idempotente; repetir si cambian las máquinas.
# Uso: infra/scripts/configurar-monitor.sh <produccion|staging>
source "$(dirname "$0")/comun.sh"
MON="$(salida '.ip_monitor.value // empty')"
[[ -n "$MON" ]] || { echo "Este entorno no tiene máquina de monitorización." >&2; exit 0; }
DOMINIO="$(salida .dominio.value)"
M="$RAIZ/infra/maquinas/monitor"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
salida '[.ips_web.value[], .ip_worker.value, .ip_monitor.value] | [{targets: map(. + ":9100")}]' > "$tmp/maquinas.json"
jq -n --arg d "$DOMINIO" '[{targets: ["https://\($d)/api/health"]}]' > "$tmp/entrada.json"
salida '[{targets: [.ips_web.value[] | "https://\(.)/api/health"]}]' > "$tmp/servidores.json"
sed "s/__DOMINIO__/$DOMINIO/g" "$M/blackbox.yml" > "$tmp/blackbox.yml"
paso "Monitor $MON"
remoto "$MON" "sudo install -d -m 0755 /opt/monitor/objetivos"
for f in compose.yaml prometheus.yml alertas.yml; do copiar "$MON" "$M/$f" "/opt/monitor/$f" 0644; done
copiar "$MON" "$tmp/blackbox.yml" /opt/monitor/blackbox.yml 0644
for f in maquinas.json entrada.json servidores.json; do copiar "$MON" "$tmp/$f" "/opt/monitor/objetivos/$f" 0644; done
copiar "$MON" "$SECRETOS/alertmanager.yml" /etc/clinicsuite/alertmanager.yml 0644
copiar "$MON" "$SECRETOS/grafana.env" /etc/clinicsuite/grafana.env
remoto "$MON" "cd /opt/monitor && sudo docker compose up -d --remove-orphans && sudo docker compose restart prometheus alertmanager blackbox"
echo "✓ Grafana: por túnel SSH (ssh -L 3000:localhost:3000 ubuntu@$MON) y http://localhost:3000"
