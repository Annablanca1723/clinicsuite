// Permisos por rol y por edición. Regla general: quien no necesita ver datos médicos, no los ve.
// Un permiso se concede solo si lo tienen a la vez el rol y la edición de la clínica.
import type { Edition, Role } from "@prisma/client";

export type Permission =
  | "agenda.view" | "agenda.edit"
  | "patient.view" | "patient.edit"
  | "clinical.view" | "clinical.edit" | "clinical.sign"
  | "injection.create"
  | "consent.collect"
  | "stock.view" | "stock.edit"
  | "billing.view" | "billing.edit"
  | "audit.view"
  | "privacy.export"
  | "settings.edit";

const MATRIX: Record<Role, Permission[]> = {
  OWNER: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit",
    "clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect",
    "stock.view", "stock.edit", "billing.view", "billing.edit", "audit.view", "settings.edit", "privacy.export",
  ],
  DOCTOR: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit",
    "clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect",
    "stock.view", "billing.view", "privacy.export",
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

/**
 * Qué puede hacer cada edición. La estética (institutos y peluquerías) no tiene nada médico: ni historia
 * clínica, ni inyecciones, ni consentimientos médicos. La base de datos lo impide también (triggers).
 */
const MEDICAL_ONLY: Permission[] = ["clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect"];
const ALL = Object.values(MATRIX).flat();
const EDITION: Record<Edition, Set<Permission>> = {
  MEDICAL: new Set(ALL),
  BEAUTY: new Set(ALL.filter((p) => !MEDICAL_ONLY.includes(p))),
};

/** Roles disponibles en cada edición (en la estética no hay médicos ni enfermería). */
export const EDITION_ROLES: Record<Edition, Role[]> = {
  MEDICAL: ["OWNER", "DOCTOR", "NURSE", "THERAPIST", "RECEPTION"],
  BEAUTY: ["OWNER", "THERAPIST", "RECEPTION"],
};

/** Quién actúa: su rol y la edición de su clínica. */
export interface Actor {
  role: Role;
  edition: Edition;
}

export function can(actor: Actor, perm: Permission): boolean {
  return EDITION_ROLES[actor.edition].includes(actor.role) && MATRIX[actor.role].includes(perm) && EDITION[actor.edition].has(perm);
}

export class ForbiddenError extends Error {
  constructor(perm: Permission) {
    super(`Sin permiso: ${perm}`);
    this.name = "ForbiddenError";
  }
}

export function assertCan(actor: Actor, perm: Permission) {
  if (!can(actor, perm)) throw new ForbiddenError(perm);
}

export const ROLE_LABEL: Record<Role, string> = {
  OWNER: "Dirección",
  DOCTOR: "Médico/a",
  NURSE: "Enfermería",
  THERAPIST: "Esteticista / estilista",
  RECEPTION: "Recepción",
};
