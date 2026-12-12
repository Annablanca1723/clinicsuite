import type { Edition, Role } from "@prisma/client";

/** Quién hace la operación. Todas las funciones de negocio lo reciben. */
export interface Ctx {
  userId: string;
  clinicId: string;
  role: Role;
  /** Edición de la clínica: decide qué módulos y permisos existen (ver rbac.ts). */
  edition: Edition;
  /**
   * Profesional sanitario registrado (tiene GLN). Solo cambia algo para dirección (OWNER): sin GLN, dirección
   * gestiona la clínica pero no ve historias ni inyecta (secreto médico, art. 321 CP; minimización, art. 7 nLPD).
   */
  physician?: boolean;
  ip?: string | null;
}
