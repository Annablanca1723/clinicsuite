// Ediciones del producto sobre la misma base de código. Qué módulos y permisos tiene cada una: rbac.ts.
// Qué datos no puede guardar la estética: triggers de la migración «ediciones».
import type { Edition } from "@prisma/client";

/** Palabras que cambian según la edición (SalonSuite no habla de pacientes, clínica ni tratamientos médicos). */
export interface EditionTerms {
  brand: string;
  label: string;
  client: string;
  clients: string;
  /** «la clínica» / «el centro» */
  business: string;
  /** «Tratamiento» / «Servicio» */
  service: string;
}

export const EDITION_INFO: Record<Edition, EditionTerms> = {
  MEDICAL: { brand: "ClinicSuite", label: "Clínica con médico", client: "Paciente", clients: "Pacientes", business: "la clínica", service: "Tratamiento" },
  BEAUTY: { brand: "SalonSuite", label: "Instituto de estética o peluquería", client: "Clienta", clients: "Clientas", business: "el centro", service: "Servicio" },
};

export const isMedical = (e: Edition) => e === "MEDICAL";
