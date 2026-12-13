output "ip_balanceador" {
  description = "IP pública del balanceador: el registro A del dominio apunta aquí."
  value       = exoscale_nlb.web.ip_address
}

output "ips_web" {
  value = [for i in exoscale_instance_pool.web.instances : i.public_ip_address]
}

output "ip_worker" {
  value = exoscale_compute_instance.worker.public_ip_address
}

output "ip_monitor" {
  value = try(exoscale_compute_instance.monitor[0].public_ip_address, null)
}

output "bd_host" {
  description = "Servidor de PostgreSQL (TLS obligatorio)."
  value       = try(regex("@([^:/]+)", exoscale_dbaas.pg.uri)[0], null)
}

output "bd_uri_admin" {
  description = "Conexión del administrador de la base. Solo para crear roles (infra/sql/roles.sql); la aplicación NUNCA la usa."
  value       = exoscale_dbaas.pg.uri
  sensitive   = true
}

output "bd_ca" {
  value     = exoscale_dbaas.pg.ca_certificate
  sensitive = true
}

output "bucket_ficheros" {
  value = aws_s3_bucket.ficheros.bucket
}

output "endpoint_ficheros" {
  value = "https://sos-${var.zona}.exo.io"
}

output "ficheros_clave" {
  description = "Clave de la aplicación para su bucket (solo ese bucket)."
  value       = exoscale_iam_api_key.app_ficheros.key
  sensitive   = true
}

output "ficheros_secreto" {
  value     = exoscale_iam_api_key.app_ficheros.secret
  sensitive = true
}

output "certificados_clave" {
  description = "Clave de DNS para el certificado (solo TXT _acme-challenge). Va SOLO al worker (configurar-worker.sh)."
  value       = exoscale_iam_api_key.certificados.key
  sensitive   = true
}

output "certificados_secreto" {
  value     = exoscale_iam_api_key.certificados.secret
  sensitive = true
}
