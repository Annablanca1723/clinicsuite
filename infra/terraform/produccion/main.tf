# Entorno «produccion» de ClinicSuite. Ver docs/DESPLIEGUE.md antes de tocar nada.
#   export EXOSCALE_API_KEY=... EXOSCALE_API_SECRET=...        (clave de despliegue de anna)
#   export AWS_ACCESS_KEY_ID=$EXOSCALE_API_KEY AWS_SECRET_ACCESS_KEY=$EXOSCALE_API_SECRET   (almacén de objetos)
#   terraform init -backend-config=backend.hcl && terraform plan && terraform apply
terraform {
  required_version = ">= 1.6"
  required_providers {
    exoscale = { source = "exoscale/exoscale", version = "~> 0.69" }
    aws      = { source = "hashicorp/aws", version = "~> 6.0" }
    random   = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # Estado de Terraform en un bucket privado de Exoscale (contiene la contraseña del administrador de la
  # base): ver backend.hcl.ejemplo. Nunca en el repositorio ni en el portátil.
  backend "s3" {}
}

provider "exoscale" {}

# El almacén de objetos de Exoscale (SOS) habla S3: se gestiona con el proveedor de AWS apuntando a Exoscale.
provider "aws" {
  region                      = var.zona
  skip_credentials_validation = true
  skip_region_validation      = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  s3_use_path_style           = true
  endpoints {
    s3 = "https://sos-${var.zona}.exo.io"
  }
}

module "entorno" {
  source = "../modulos/entorno"

  entorno      = "produccion"
  zona         = var.zona
  dominio      = var.dominio
  zona_dns     = var.zona_dns
  email_avisos = var.email_avisos
  clave_ssh    = var.clave_ssh
  ips_admin    = var.ips_admin

  # «La más estable» (decisión de anna, 13/12/2026; revisiones/opciones-alojamiento.md): 2 servidores web en
  # hosts distintos, worker aparte y base con DOS réplicas en vivo y 31 días de vuelta a cualquier minuto.
  web_cantidad     = 2
  web_tipo         = "standard.large"
  worker_tipo      = "standard.medium"
  monitor_tipo     = "standard.small"
  bd_plan          = "premium-4"
  proteger_borrado = true
}
