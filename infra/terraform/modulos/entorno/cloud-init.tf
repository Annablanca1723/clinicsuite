# Configuración inicial de cada máquina (cloud-init). Se genera con yamlencode para que no haya
# errores de sangría. NO contiene ningún secreto ni clave: el user_data se puede leer desde la máquina.

locals {
  maquinas = "${path.module}/../../../maquinas"

  # Común: hora suiza, actualizaciones de seguridad automáticas, Docker y métricas de la máquina.
  base = {
    timezone        = "Europe/Zurich"
    package_update  = true
    package_upgrade = true
    packages        = ["docker.io", "docker-compose-v2", "prometheus-node-exporter", "unattended-upgrades", "chrony", "jq", "curl"]
  }
  # Los contenedores no pueden leer los metadatos de la máquina (169.254.169.254): un fallo en la aplicación
  # no puede sacar de ahí nada (revisión PR 18, B1).
  base_files = [
    { path = "/etc/systemd/system/bloquear-metadatos.service", permissions = "0644", content = file("${local.maquinas}/comun/bloquear-metadatos.service") },
  ]
  base_runcmd = [
    "systemctl daemon-reload",
    "systemctl enable --now docker chrony prometheus-node-exporter unattended-upgrades bloquear-metadatos",
    "install -d -m 0700 /etc/clinicsuite",
    "install -d -m 0755 /opt/clinicsuite",
  ]

  # Servidores web: solo lo común y el entorno (sin secretos ni claves). Lo demás (compose, Caddy, vigilante,
  # certificado) lo instala y actualiza infra/scripts/desplegar.sh en cada despliegue.
  cloud_init_web = "#cloud-config\n${yamlencode(merge(local.base, {
    write_files = concat(local.base_files, [
      {
        path        = "/etc/clinicsuite/entorno.env"
        permissions = "0644"
        content     = "DOMINIO=${var.dominio}\nIMAGEN=${var.imagen}\nENTORNO=${var.entorno}\n"
      },
    ])
    runcmd = local.base_runcmd
  }))}"

  cloud_init_worker = "#cloud-config\n${yamlencode(merge(local.base, {
    write_files = local.base_files
    packages    = concat(local.base.packages, ["postgresql-client-16", "age", "rclone"])
    runcmd      = concat(local.base_runcmd, ["install -d -m 0750 /var/lib/clinicsuite/copias /var/lib/prometheus/node-exporter"])
    # Copias, restauración y certificado: los instala infra/scripts/configurar-worker.sh.
  }))}"

  cloud_init_monitor = "#cloud-config\n${yamlencode(merge(local.base, {
    write_files = local.base_files
    runcmd      = local.base_runcmd
    # Prometheus, Alertmanager y Grafana los instala infra/scripts/configurar-monitor.sh.
  }))}"
}
