import type { Edition, Role } from "@prisma/client";

/** Quién hace la operación. Todas las funciones de negocio lo reciben. */
export interface Ctx {
  userId: string;
  clinicId: string;
  role: Role;
  /** Edición de la clínica: decide qué módulos y permisos existen (ver rbac.ts). */
  edition: Edition;
  ip?: string | null;
}
