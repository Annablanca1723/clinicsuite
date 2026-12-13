variable "zona" {
  type    = string
  default = "ch-gva-2"
}
variable "dominio" {
  type = string
}
variable "zona_dns" {
  type = string
}
variable "email_avisos" {
  type = string
}
variable "clave_ssh" {
  type = string
}
variable "ips_admin" {
  type    = list(string)
  default = []
}
