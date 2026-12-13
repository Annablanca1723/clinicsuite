#!/usr/bin/env bash
# Prepara el worker: copias (horaria y diaria), restauración de prueba semanal y certificado TLS.
# Idempotente. Uso: infra/scripts/configurar-worker.sh <produccion|staging>
# Ejecutarlo ANTES del primer despliegue (el despliegue reparte el certificado que pide el worker).
source "$(dirname "$0")/comun.sh"
W="$(salida .ip_worker.value)"
M="$RAIZ/infra/maquinas/worker"
paso "Worker $W"
for s in copia.sh restaurar-prueba.sh renovar-certificado.sh; do copiar "$W" "$M/$s" "/opt/clinicsuite/$s" 0755; done
for u in copia@.service copia-horaria.timer copia-diaria.timer restaurar-prueba.service restaurar-prueba.timer \
         renovar-certificado.service renovar-certificado.timer; do
  copiar "$W" "$M/$u" "/etc/systemd/system/$u" 0644
done
copiar "$W" "$SECRETOS/copias.env" /etc/clinicsuite/copias.env
copiar "$W" "$SECRETOS/copias-clave.txt" /etc/clinicsuite/copias-clave.txt
printf 'DOMINIO=%s\nEMAIL_AVISOS=%s\nIMAGEN=%s\nENTORNO=%s\n' "$(salida .dominio.value)" "$(salida .email_avisos.value)" "$(salida .imagen.value)" "$ENTORNO" \
  | remoto "$W" "sudo sh -c 'cat > /etc/clinicsuite/entorno.env'"
# Clave de DNS (solo TXT _acme-challenge): directamente del estado de Terraform al worker, por la entrada
# estándar (ni en disco local ni en argumentos). Los servidores web no la tienen nunca.
printf 'EXOSCALE_API_KEY=%s\nEXOSCALE_API_SECRET=%s\n' \
  "$(terraform -chdir="$RAIZ/infra/terraform/$ENTORNO" output -raw certificados_clave)" \
  "$(terraform -chdir="$RAIZ/infra/terraform/$ENTORNO" output -raw certificados_secreto)" \
  | remoto "$W" "sudo sh -c 'umask 077; cat > /etc/clinicsuite/certificados.env'"
# Clave SSH con la que el worker entrega el certificado (los servidores web solo le dejan ejecutar recibir-certificado.sh).
remoto "$W" "sudo test -f /etc/clinicsuite/id_certificados || sudo ssh-keygen -q -t ed25519 -N '' -C certificados@worker -f /etc/clinicsuite/id_certificados"
salida '.ips_web.value[]' | remoto "$W" "sudo sh -c 'cat > /etc/clinicsuite/webs.txt'"
remoto "$W" "sudo systemctl daemon-reload && sudo systemctl enable --now copia-horaria.timer copia-diaria.timer restaurar-prueba.timer renovar-certificado.timer"

paso "Certificado TLS"
# La primera vez los servidores web aún no aceptan la entrega: lo hará el despliegue.
remoto "$W" "sudo systemctl start renovar-certificado.service" || echo "  (entrega pendiente: la hará desplegar.sh)"
paso "Primeras copias y primera restauración de prueba"
remoto "$W" "sudo systemctl start copia@horaria.service copia@diaria.service && sudo systemctl start restaurar-prueba.service && sudo journalctl -u copia@horaria -u copia@diaria -u restaurar-prueba -n 8 --no-pager"
