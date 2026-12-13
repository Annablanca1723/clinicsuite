# Copias externas en OTRO proveedor suizo: cloudscale.ch, ubicación RMA (Rümlang, ZH), la única con
# bloqueo de objetos. Un bucket por entorno con retención obligatoria de 30 días: ni un error, ni un
# atacante con la clave, ni siquiera nosotros podemos borrar una copia antes de tiempo.
#
#   export CLOUDSCALE_API_TOKEN=...   (token de anna, con permiso de escritura)
#   terraform init -backend-config=backend.hcl
#   terraform apply -target=cloudscale_objects_user.copias   # 1º: el usuario de objetos (sus claves crean el bucket)
#   terraform apply                                          # 2º: los buckets con bloqueo
terraform {
  required_version = ">= 1.6"
  required_providers {
    cloudscale = { source = "cloudscale-ch/cloudscale", version = "~> 5.0" }
    aws        = { source = "hashicorp/aws", version = "~> 6.0" }
    random     = { source = "hashicorp/random", version = "~> 3.6" }
  }
  backend "s3" {}
}

provider "cloudscale" {}

resource "cloudscale_objects_user" "copias" {
  display_name = "clinicsuite-copias"
  tags         = { app = "clinicsuite" }
}

provider "aws" {
  region                      = "rma"
  access_key                  = cloudscale_objects_user.copias.keys[0].access_key
  secret_key                  = cloudscale_objects_user.copias.keys[0].secret_key
  skip_credentials_validation = true
  skip_region_validation      = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  s3_use_path_style           = true
  endpoints {
    s3 = "https://objects.rma.cloudscale.ch"
  }
}

variable "entornos" {
  type    = set(string)
  default = ["produccion", "staging"]
}

variable "dias_retencion" {
  description = "Días que cada copia no se puede borrar ni modificar. Debe constar en el contrato de encargo (crypto-shredding)."
  type        = number
  default     = 30
}

resource "random_id" "sufijo" {
  byte_length = 4
}

resource "aws_s3_bucket" "copias" {
  for_each            = var.entornos
  bucket              = "clinicsuite-${each.key}-copias-${random_id.sufijo.hex}"
  object_lock_enabled = true # solo se puede activar al crear el bucket
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_object_lock_configuration" "copias" {
  for_each = aws_s3_bucket.copias
  bucket   = each.value.id
  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = var.dias_retencion
    }
  }
}

# Pasado el bloqueo, las copias viejas se borran solas (no se guardan datos más de lo necesario).
resource "aws_s3_bucket_lifecycle_configuration" "copias" {
  for_each = aws_s3_bucket.copias
  bucket   = each.value.id
  rule {
    id     = "borrar-pasada-la-retencion"
    status = "Enabled"
    filter {}
    expiration {
      days = var.dias_retencion + 5
    }
    noncurrent_version_expiration {
      noncurrent_days = var.dias_retencion + 5
    }
  }
}

output "buckets" {
  value = { for k, b in aws_s3_bucket.copias : k => b.bucket }
}

output "rclone" {
  description = "Líneas para ~/.clinicsuite/<entorno>/copias.env"
  value       = "RCLONE_CONFIG_CLOUDSCALE_ACCESS_KEY_ID=${cloudscale_objects_user.copias.keys[0].access_key}\nRCLONE_CONFIG_CLOUDSCALE_SECRET_ACCESS_KEY=${cloudscale_objects_user.copias.keys[0].secret_key}"
  sensitive   = true
}
