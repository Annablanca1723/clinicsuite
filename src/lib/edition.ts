// Ediciones del producto sobre la misma base de código. Qué módulos y permisos tiene cada una: rbac.ts.
// Qué datos no puede guardar la estética: triggers de la migración «ediciones».
import type { Edition } from "@prisma/client";

export const EDITION_INFO: Record<Edition, { brand: string; label: string; client: string; clients: string }> = {
  MEDICAL: { brand: "ClinicSuite", label: "Clínica con médico", client: "Paciente", clients: "Pacientes" },
  BEAUTY: { brand: "SalonSuite", label: "Instituto de estética o peluquería", client: "Clienta", clients: "Clientas" },
};

export const isMedical = (e: Edition) => e === "MEDICAL";
