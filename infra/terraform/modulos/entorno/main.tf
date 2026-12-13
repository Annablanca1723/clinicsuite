# Un entorno completo de ClinicSuite en Exoscale (producción o staging), tal como lo describe
# la auditoría de estabilidad (sección 6) y docs/DESPLIEGUE.md:
#
#   Internet ─► NLB ─► servidores web (grupo de máquinas, en hosts distintos)
#               worker (copias diarias, restauración de prueba; más adelante la cola)
#               monitorización (Prometheus, Alertmanager, Grafana)
#               PostgreSQL gestionado (primario + réplica, vuelta a cualquier minuto)
#               almacén de objetos (fotos y documentos, ya cifrados por la aplicación)
#
# Aquí NO hay secretos de la aplicación (clave de datos clínicos, contraseña de la base para la app):
# los pone el script de despliegue en cada máquina, desde el ordenador de quien despliega.

locals {
  nombre   = "clinicsuite-${var.entorno}"
  etiqueta = { app = "clinicsuite", entorno = var.entorno }
}

data "exoscale_template" "so" {
  zone = var.zona
  name = var.plantilla_so
}

# ---------- Red: qué puede hablar con qué ----------

resource "exoscale_security_group" "web" {
  name        = "${local.nombre}-web"
  description = "Servidores web: 80/443 desde internet (llega por el NLB, que conserva la IP del cliente)"
}

resource "exoscale_security_group" "interno" {
  name        = "${local.nombre}-interno"
  description = "Worker y monitorización: sin entradas públicas"
}

resource "exoscale_security_group_rule" "web_https" {
  for_each          = toset(["0.0.0.0/0", "::/0"])
  security_group_id = exoscale_security_group.web.id
  type              = "INGRESS"
  protocol          = "TCP"
  cidr              = each.value
  start_port        = 443
  end_port          = 443
}

resource "exoscale_security_group_rule" "web_http" {
  for_each          = toset(["0.0.0.0/0", "::/0"])
  security_group_id = exoscale_security_group.web.id
  type              = "INGRESS"
  protocol          = "TCP"
  cidr              = each.value
  start_port        = 80
  end_port          = 80
}

# El worker entrega el certificado TLS a los servidores web por SSH, con una clave que solo puede ejecutar
# recibir-certificado.sh (ver infra/maquinas/web).
resource "exoscale_security_group_rule" "ssh_certificados" {
  security_group_id      = exoscale_security_group.web.id
  type                   = "INGRESS"
  protocol               = "TCP"
  user_security_group_id = exoscale_security_group.interno.id
  start_port             = 22
  end_port               = 22
}

# Métricas de las máquinas (node_exporter) solo para la monitorización.
resource "exoscale_security_group_rule" "metricas" {
  for_each               = { web = exoscale_security_group.web.id, interno = exoscale_security_group.interno.id }
  security_group_id      = each.value
  type                   = "INGRESS"
  protocol               = "TCP"
  user_security_group_id = exoscale_security_group.interno.id
  start_port             = 9100
  end_port               = 9100
}

resource "exoscale_security_group_rule" "ssh_admin" {
  for_each = {
    for par in setproduct(keys({ web = 1, interno = 1 }), var.ips_admin) : "${par[0]}-${par[1]}" => par
  }
  security_group_id = each.value[0] == "web" ? exoscale_security_group.web.id : exoscale_security_group.interno.id
  type              = "INGRESS"
  protocol          = "TCP"
  cidr              = each.value[1]
  start_port        = 22
  end_port          = 22
}

# Grafana no se abre a internet: solo por túnel SSH (la contraseña no viaja en claro).

# Los servidores web nunca en el mismo host físico: una avería de host no tumba los dos.
resource "exoscale_anti_affinity_group" "web" {
  name        = "${local.nombre}-web"
  description = "Servidores web en hosts distintos"
}

# ---------- Claves de servicio con el mínimo permiso ----------

# La aplicación solo puede leer y escribir en SU bucket (fotos y documentos cifrados).
resource "exoscale_iam_role" "app_ficheros" {
  name        = "${local.nombre}-app-ficheros"
  description = "ClinicSuite: solo el bucket de ficheros de este entorno"
  editable    = true
  policy = {
    default_service_strategy = "deny"
    services = {
      sos = {
        type = "rules"
        rules = [{
          action     = "allow"
          expression = "parameters.bucket == '${aws_s3_bucket.ficheros.bucket}' && operation in ['get-object', 'put-object', 'delete-object', 'list-objects', 'head-object']"
        }]
      }
    }
  }
}

resource "exoscale_iam_api_key" "app_ficheros" {
  name    = "${local.nombre}-app-ficheros"
  role_id = exoscale_iam_role.app_ficheros.id
}

# Renovar el certificado TLS (reto DNS-01 de Let's Encrypt). La clave la tiene SOLO el worker (sin entradas
# públicas), nunca los servidores web, y solo puede crear y borrar registros TXT «_acme-challenge» de la zona
# del dominio (revisión PR 18, B1). Con más permiso, quien la robara podría emitir certificados y suplantar
# ClinicSuite.
resource "exoscale_iam_role" "certificados" {
  name        = "${local.nombre}-certificados"
  description = "ClinicSuite: solo registros TXT _acme-challenge de ${var.zona_dns}"
  editable    = true
  policy = {
    default_service_strategy = "deny"
    services = {
      dns = {
        type = "rules"
        rules = [
          {
            action     = "allow"
            expression = "operation in ['list-dns-domains', 'get-dns-domain', 'list-dns-domain-records', 'get-dns-domain-record']"
          },
          {
            action     = "allow"
            expression = "operation == 'create-dns-domain-record' && resources.dns_domain.unicode_name == '${var.zona_dns}' && parameters.type == 'TXT' && parameters.name.startsWith('_acme-challenge')"
          },
          {
            action     = "allow"
            expression = "operation in ['update-dns-domain-record', 'delete-dns-domain-record'] && resources.dns_domain.unicode_name == '${var.zona_dns}' && resources.dns_domain_record.type == 'TXT' && resources.dns_domain_record.name.startsWith('_acme-challenge')"
          },
        ]
      }
    }
  }
}

resource "exoscale_iam_api_key" "certificados" {
  name    = "${local.nombre}-certificados"
  role_id = exoscale_iam_role.certificados.id
}

# ---------- Máquinas ----------

resource "exoscale_instance_pool" "web" {
  zone                    = var.zona
  name                    = "${local.nombre}-web"
  size                    = var.web_cantidad
  template_id             = data.exoscale_template.so.id
  instance_type           = var.web_tipo
  disk_size               = var.disco_gb
  key_pair                = var.clave_ssh
  instance_prefix         = "${local.nombre}-web"
  security_group_ids      = [exoscale_security_group.web.id]
  anti_affinity_group_ids = [exoscale_anti_affinity_group.web.id]
  labels                  = merge(local.etiqueta, { rol = "web" })
  user_data               = local.cloud_init_web
}

resource "exoscale_compute_instance" "worker" {
  zone               = var.zona
  name               = "${local.nombre}-worker"
  type               = var.worker_tipo
  template_id        = data.exoscale_template.so.id
  disk_size          = var.disco_gb + 70 # espacio para la restauración de prueba
  ssh_keys           = [var.clave_ssh]
  security_group_ids = [exoscale_security_group.interno.id]
  labels             = merge(local.etiqueta, { rol = "worker" })
  user_data          = local.cloud_init_worker
}

resource "exoscale_compute_instance" "monitor" {
  count              = var.monitor_tipo == null ? 0 : 1
  zone               = var.zona
  name               = "${local.nombre}-monitor"
  type               = var.monitor_tipo
  template_id        = data.exoscale_template.so.id
  disk_size          = var.disco_gb
  ssh_keys           = [var.clave_ssh]
  security_group_ids = [exoscale_security_group.interno.id]
  labels             = merge(local.etiqueta, { rol = "monitor" })
  user_data          = local.cloud_init_monitor
}

locals {
  ips_web    = [for i in exoscale_instance_pool.web.instances : "${i.public_ip_address}/32"]
  ips_worker = ["${exoscale_compute_instance.worker.public_ip_address}/32"]
}

# ---------- Balanceador ----------

resource "exoscale_nlb" "web" {
  zone        = var.zona
  name        = local.nombre
  description = "Entrada de las clínicas (${var.dominio})"
  labels      = local.etiqueta
}

resource "exoscale_nlb_service" "https" {
  zone             = var.zona
  nlb_id           = exoscale_nlb.web.id
  name             = "https"
  instance_pool_id = exoscale_instance_pool.web.id
  protocol         = "tcp"
  port             = 443
  target_port      = 443
  # Cada clínica (por IP de origen) va siempre al mismo servidor mientras esté sano: durante un despliegue
  # no se mezclan páginas de una versión con acciones de la otra (revisión PR 18, B6).
  strategy = "source-hash"
  # Solo recibe pacientes el servidor que responde «listo» (base accesible y sin retirarse por despliegue).
  healthcheck {
    mode     = "https"
    port     = 443
    uri      = "/api/health"
    tls_sni  = var.dominio
    interval = 5
    timeout  = 3
    retries  = 2
  }
}

resource "exoscale_nlb_service" "http" {
  zone             = var.zona
  nlb_id           = exoscale_nlb.web.id
  name             = "http"
  instance_pool_id = exoscale_instance_pool.web.id
  protocol         = "tcp"
  port             = 80
  target_port      = 80
  healthcheck {
    mode     = "tcp"
    port     = 80
    interval = 10
    timeout  = 3
    retries  = 2
  }
}

# ---------- Base de datos ----------

resource "random_password" "bd_admin" {
  length  = 40
  special = false
}

resource "exoscale_dbaas" "pg" {
  zone                   = var.zona
  name                   = "${local.nombre}-pg"
  type                   = "pg"
  plan                   = var.bd_plan
  maintenance_dow        = "sunday"
  maintenance_time       = "03:00:00"
  termination_protection = var.proteger_borrado

  pg = {
    version         = var.bd_version
    admin_username  = "clinicsuite_admin"
    admin_password  = random_password.bd_admin.result
    backup_schedule = var.bd_hora_copia
    # Solo las máquinas de este entorno y las IP de administración. El resto de internet, nada.
    # Si cambian las máquinas web (grupo recreado), hay que volver a aplicar Terraform.
    ip_filter = concat(local.ips_web, local.ips_worker, var.ips_admin)
    pg_settings = jsonencode({
      # Ninguna consulta ni transacción abandonada bloquea la clínica (P0-7 de la auditoría).
      idle_in_transaction_session_timeout = 60000
      log_min_duration_statement          = 1000
      timezone                            = "UTC"
    })
  }
}

# ---------- Almacén de objetos (fotos y documentos, ya cifrados por la aplicación) ----------

resource "random_id" "bucket" {
  byte_length = 4
}

resource "aws_s3_bucket" "ficheros" {
  bucket = "${local.nombre}-ficheros-${random_id.bucket.hex}"
  lifecycle {
    prevent_destroy = true
  }
}

# Un borrado o sobrescritura por error se puede deshacer (versiones anteriores).
resource "aws_s3_bucket_versioning" "ficheros" {
  bucket = aws_s3_bucket.ficheros.id
  versioning_configuration {
    status = "Enabled"
  }
}

# Versiones antiguas: se guardan 30 días para deshacer errores y luego desaparecen. Así una foto destruida
# por el plazo de conservación (o retirada) deja de existir del todo a los 30 días como mucho
# (docs/CUMPLIMIENTO.md). Hay que comprobar en staging que SOS aplica la regla (DESPLIEGUE.md §4.6).
resource "aws_s3_bucket_lifecycle_configuration" "ficheros" {
  bucket     = aws_s3_bucket.ficheros.id
  depends_on = [aws_s3_bucket_versioning.ficheros]

  rule {
    id     = "versiones-antiguas"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 2
    }
  }

  rule {
    id     = "marcas-de-borrado"
    status = "Enabled"
    filter {}
    expiration {
      expired_object_delete_marker = true
    }
  }
}

# SOS: los buckets son privados por defecto; no se da acceso público a nada.
