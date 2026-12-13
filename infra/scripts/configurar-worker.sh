#!/usr/bin/env bash
# Instala en el worker las copias (horaria y diaria) y la restauración de prueba semanal. Idempotente.
# Uso: infra/scripts/configurar-worker.sh <produccion|staging>
source "$(dirname "$0")/comun.sh"
W="$(salida .ip_worker.value)"
M="$RAIZ/infra/maquinas/worker"
paso "Worker $W"
for s in copia.sh restaurar-prueba.sh; do copiar "$W" "$M/$s" "/opt/clinicsuite/$s" 0755; done
for u in copia@.service copia-horaria.timer copia-diaria.timer restaurar-prueba.service restaurar-prueba.timer; do copiar "$W" "$M/$u" "/etc/systemd/system/$u" 0644; done
copiar "$W" "$SECRETOS/copias.env" /etc/clinicsuite/copias.env
copiar "$W" "$SECRETOS/copias-clave.txt" /etc/clinicsuite/copias-clave.txt
remoto "$W" "sudo systemctl daemon-reload && sudo systemctl enable --now copia-horaria.timer copia-diaria.timer restaurar-prueba.timer"
paso "Primera copia y primera restauración de prueba (ahora mismo)"
remoto "$W" "sudo systemctl start copia@horaria.service copia@diaria.service && sudo systemctl start restaurar-prueba.service && sudo journalctl -u copia@horaria -u copia@diaria -u restaurar-prueba -n 8 --no-pager"
