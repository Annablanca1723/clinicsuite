terraform {
  required_version = ">= 1.6"
  required_providers {
    exoscale = {
      source  = "exoscale/exoscale"
      version = "~> 0.69"
    }
    aws = {
      # Solo para el almacén de objetos de Exoscale (SOS), que es compatible con S3:
      # el proveedor de Exoscale no gestiona buckets.
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
