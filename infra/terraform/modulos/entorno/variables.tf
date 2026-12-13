variable "entorno" {
  description = "Nombre del entorno: produccion o staging. Va en el nombre de cada recurso."
  type        = string
  validation {
    condition     = contains(["produccion", "staging"], var.entorno)
    error_message = "El entorno es «produccion» o «staging»."
  }
}

variable "zona" {
  description = "Zona de Exoscale. ch-gva-2 (Ginebra) o ch-dk-2 (Zúrich)."
  type        = string
  default     = "ch-gva-2"
}

variable "dominio" {
  description = "Nombre con el que entran las clínicas (p. ej. app.clinicsuite.ch). Su DNS debe estar en Exoscale para renovar el certificado."
  type        = string
}

variable "zona_dns" {
  description = "Zona DNS en Exoscale que contiene el dominio (p. ej. clinicsuite.ch). La clave de certificados solo puede tocar sus TXT _acme-challenge."
  type        = string
}

variable "web_cantidad" {
  description = "Servidores web detrás del balanceador. 2 en producción: si uno cae, el otro sigue atendiendo."
  type        = number
  default     = 2
}

variable "web_tipo" {
  type    = string
  default = "standard.large"
}

variable "worker_tipo" {
  type    = string
  default = "standard.medium"
}

variable "monitor_tipo" {
  description = "Máquina de monitorización (Prometheus, Grafana, Alertmanager). null = sin máquina propia (staging)."
  type        = string
  default     = "standard.small"
  nullable    = true
}

variable "disco_gb" {
  type    = number
  default = 30
}

variable "plantilla_so" {
  description = "Sistema operativo de las máquinas (plantilla pública de Exoscale)."
  type        = string
  default     = "Linux Ubuntu 24.04 LTS 64-bit"
}

variable "bd_plan" {
  description = "Plan de PostgreSQL gestionado. premium-4 = primario + 2 réplicas y 31 días de vuelta a cualquier minuto; business-4 = 1 réplica y 15 días."
  type        = string
  default     = "premium-4"
}

variable "bd_version" {
  type    = string
  default = "16"
}

variable "bd_hora_copia" {
  description = "Hora (UTC) de la copia diaria del proveedor. De noche en Suiza."
  type        = string
  default     = "01:30"
}

variable "clave_ssh" {
  description = "Nombre de la clave SSH ya subida a Exoscale (la crea anna en la consola, ver docs/DESPLIEGUE.md)."
  type        = string
}

variable "ips_admin" {
  description = "IP fijas (CIDR) desde las que se administra: SSH a las máquinas y acceso directo a la base. Vacío = nadie."
  type        = list(string)
  default     = []
}

variable "imagen" {
  description = "Imagen Docker de la aplicación sin etiqueta (la etiqueta = commit la pone el despliegue)."
  type        = string
  default     = "ghcr.io/annablanca1723/clinicsuite"
}

variable "proteger_borrado" {
  description = "Impide borrar la base desde Terraform. Siempre true en producción."
  type        = bool
  default     = true
}

variable "email_avisos" {
  description = "Correo para Let's Encrypt (avisos de caducidad del certificado)."
  type        = string
}
