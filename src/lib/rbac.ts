// Permisos por rol y por edición. Regla general: quien no necesita ver datos médicos, no los ve.
// Un permiso se concede solo si lo tienen a la vez el rol y la edición de la clínica.
import type { Edition, Role } from "@prisma/client";

export type Permission =
  | "agenda.view" | "agenda.edit"
  | "patient.view" | "patient.edit"
  | "clinical.view" | "clinical.edit" | "clinical.sign"
  | "injection.create"
  | "consent.collect"
  /**
   * Notas de tratamiento de la esteticista en la clínica médica (ronda de pruebas 10, F19): escribe y lee SOLO
   * las notas de tratamiento (no la historia clínica, ni la anamnesis, ni las inyecciones).
   */
  | "treatment.note"
  | "stock.view" | "stock.edit"
  | "billing.view" | "billing.edit"
  /** Abonos (notas de crédito): reducen el IVA y sacan dinero de caja. Solo dirección (revisión fiscal PR 31, M3). */
  | "billing.credit"
  | "audit.view"
  | "privacy.export"
  | "settings.edit";

const MATRIX: Record<Role, Permission[]> = {
  OWNER: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit",
    "clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect",
    "stock.view", "stock.edit", "billing.view", "billing.edit", "billing.credit", "audit.view", "settings.edit", "privacy.export",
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
  THERAPIST: ["agenda.view", "agenda.edit", "patient.view", "consent.collect", "treatment.note", "stock.view"],
  RECEPTION: [
    "agenda.view", "agenda.edit", "patient.view", "patient.edit", "consent.collect",
    "billing.view", "billing.edit",
  ],
};

/**
 * Qué puede hacer cada edición. La estética (institutos y peluquerías) no tiene nada médico: ni historia
 * clínica, ni inyecciones, ni consentimientos médicos. La base de datos lo impide también (triggers).
 */
const MEDICAL_ONLY: Permission[] = ["clinical.view", "clinical.edit", "clinical.sign", "injection.create", "consent.collect", "treatment.note"];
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

/** Quién actúa: su rol, la edición de su clínica y si es profesional sanitario registrado (GLN). */
export interface Actor {
  role: Role;
  edition: Edition;
  physician?: boolean;
}

/**
 * Datos de salud en la edición médica: solo personal sanitario. Dirección (OWNER) solo los tiene si es médico
 * (cuenta con GLN); si no, gestiona agenda, caja, stock, usuarios y registro, pero no ve historias, no inyecta,
 * no recoge consentimientos ni exporta datos de salud (secreto médico; revisión PR 4).
 */
const HEALTH_DATA: Permission[] = [...MEDICAL_ONLY, "privacy.export"];

/**
 * ¿Tiene esta cuenta un GLN comprobado en MedReg? Solo eso la hace médico (revisión PR 28, G1): un GLN con el
 * dígito de control bien calculado se puede inventar. Misma regla que is_physician() en la base.
 */
export function physicianFlag(u: { gln: string | null; glnVerifiedAt?: Date | null }, now = Date.now()): boolean {
  // La comprobación caduca al año: una autorización de ejercicio se puede retirar (revisión PR 29).
  return !!u.gln && !!u.glnVerifiedAt && now - u.glnVerifiedAt.getTime() < GLN_VERIFICATION_VALID_MS;
}

/** Validez de la comprobación en MedReg: 365 días. Igual que en is_physician() de la base. */
export const GLN_VERIFICATION_VALID_MS = 365 * 86400_000;

/** Médico a efectos clínicos: rol médico o dirección (médico-director), con el GLN comprobado. */
export function isPhysician(actor: { role: Role; physician?: boolean }): boolean {
  return (actor.role === "DOCTOR" || actor.role === "OWNER") && !!actor.physician;
}

export function can(actor: Actor, perm: Permission): boolean {
  // Dirección sin GLN comprobado, o un médico cuyo GLN aún no se ha comprobado: sin datos de salud.
  if (actor.edition === "MEDICAL" && (actor.role === "OWNER" || actor.role === "DOCTOR") && !actor.physician && HEALTH_DATA.includes(perm)) return false;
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
