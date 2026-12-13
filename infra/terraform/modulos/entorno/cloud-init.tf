# Configuración inicial de cada máquina (cloud-init). Se genera con yamlencode para que no haya
# errores de sangría. No contiene secretos de la aplicación: solo la clave de DNS de los servidores web,
# que únicamente sirve para renovar el certificado.

locals {
  maquinas = "${path.module}/../../../maquinas"

  # Común: hora suiza, actualizaciones de seguridad automáticas, Docker y métricas de la máquina.
  base = {
    timezone        = "Europe/Zurich"
    package_update  = true
    package_upgrade = true
    packages        = ["docker.io", "docker-compose-v2", "prometheus-node-exporter", "unattended-upgrades", "chrony", "jq", "curl"]
  }
  base_runcmd = [
    "systemctl enable --now docker chrony prometheus-node-exporter unattended-upgrades",
    "install -d -m 0700 /etc/clinicsuite",
    "install -d -m 0755 /opt/clinicsuite",
  ]

  cloud_init_web = "#cloud-config\n${yamlencode(merge(local.base, {
    write_files = [
      { path = "/opt/clinicsuite/compose.yaml", permissions = "0644", content = file("${local.maquinas}/web/compose.yaml") },
      { path = "/opt/clinicsuite/Caddyfile", permissions = "0644", content = file("${local.maquinas}/web/Caddyfile") },
      { path = "/opt/clinicsuite/renovar-certificado.sh", permissions = "0755", content = file("${local.maquinas}/web/renovar-certificado.sh") },
      { path = "/etc/systemd/system/renovar-certificado.service", permissions = "0644", content = file("${local.maquinas}/web/renovar-certificado.service") },
      { path = "/etc/systemd/system/renovar-certificado.timer", permissions = "0644", content = file("${local.maquinas}/web/renovar-certificado.timer") },
      {
        path        = "/etc/clinicsuite/entorno.env"
        permissions = "0644"
        content     = "DOMINIO=${var.dominio}\nEMAIL_AVISOS=${var.email_avisos}\nIMAGEN=${var.imagen}\nENTORNO=${var.entorno}\n"
      },
      {
        path        = "/etc/clinicsuite/certificados.env"
        permissions = "0600"
        content     = "EXOSCALE_API_KEY=${exoscale_iam_api_key.certificados.key}\nEXOSCALE_API_SECRET=${exoscale_iam_api_key.certificados.secret}\n"
      },
    ]
    runcmd = concat(local.base_runcmd, [
      "install -d -m 0700 /etc/clinicsuite/certs",
      "/opt/clinicsuite/renovar-certificado.sh",
      "systemctl daemon-reload",
      "systemctl enable --now renovar-certificado.timer",
      # La aplicación arranca con el primer despliegue (infra/scripts/desplegar.sh), que trae los secretos.
    ])
  }))}"

  cloud_init_worker = "#cloud-config\n${yamlencode(merge(local.base, {
    packages = concat(local.base.packages, ["postgresql-client-16", "age", "rclone"])
    runcmd   = concat(local.base_runcmd, ["install -d -m 0750 /var/lib/clinicsuite/copias /var/lib/prometheus/node-exporter"])
    # Los scripts de copia y restauración los instala infra/scripts/configurar-worker.sh.
  }))}"

  cloud_init_monitor = "#cloud-config\n${yamlencode(merge(local.base, {
    runcmd = local.base_runcmd
    # Prometheus, Alertmanager y Grafana los instala infra/scripts/configurar-monitor.sh.
  }))}"
}
