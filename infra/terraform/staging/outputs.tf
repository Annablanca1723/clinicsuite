# Los scripts de infra/scripts leen estas salidas (terraform output -json).
output "dominio" { value = var.dominio }
output "imagen" { value = "ghcr.io/annablanca1723/clinicsuite" }
output "ip_balanceador" { value = module.entorno.ip_balanceador }
output "ips_web" { value = module.entorno.ips_web }
output "ip_worker" { value = module.entorno.ip_worker }
output "ip_monitor" { value = module.entorno.ip_monitor }
output "bd_host" { value = module.entorno.bd_host }
output "bucket_ficheros" { value = module.entorno.bucket_ficheros }
output "endpoint_ficheros" { value = module.entorno.endpoint_ficheros }
output "bd_uri_admin" {
  value     = module.entorno.bd_uri_admin
  sensitive = true
}
output "bd_ca" {
  value     = module.entorno.bd_ca
  sensitive = true
}
output "ficheros_clave" {
  value     = module.entorno.ficheros_clave
  sensitive = true
}
output "ficheros_secreto" {
  value     = module.entorno.ficheros_secreto
  sensitive = true
}
