// Permisos por rol. Regla general: quien no necesita ver datos médicos, no los ve.
import type { Role } from "@prisma/client";

export type Permission =
  | "agenda.view" | "agenda.edit"
  | "patient.view" | "patient.edit"
  | "clinical.view" | "clinical.edit" | "clinical.sign"
  | "injection.create"
  | "consent.collect"
  | "stock.view" | "stock.edit"
  | "billing.view" | "billing.edit"
  | "audit.view"
  | "settings.edit";

const MATRIX: Record<Role, Permission[]> = {
  OWNER: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit",
    "clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect",
    "stock.view", "stock.edit", "billing.view", "billing.edit", "audit.view", "settings.edit",
  ],
  DOCTOR: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit",
    "clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect",
    "stock.view", "billing.view",
  ],
  NURSE: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit",
    "clinical.view", "clinical.edit", "injection.create", "consent.collect", "stock.view", "stock.edit",
  ],
  THERAPIST: ["agenda.view", "agenda.edit", "patient.view", "consent.collect", "stock.view"],
  RECEPTION: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit", "consent.collect",
    "billing.view", "billing.edit",
  ],
};

export function can(role: Role, perm: Permission): boolean {
  return MATRIX[role].includes(perm);
}

export class ForbiddenError extends Error {
  constructor(perm: Permission) {
    super(`Sin permiso: ${perm}`);
    this.name = "ForbiddenError";
  }
}

export function assertCan(role: Role, perm: Permission) {
  if (!can(role, perm)) throw new ForbiddenError(perm);
}

export const ROLE_LABEL: Record<Role, string> = {
  OWNER: "Dirección",
  DOCTOR: "Médico/a",
  NURSE: "Enfermería",
  THERAPIST: "Esteticista",
  RECEPTION: "Recepción",
};
