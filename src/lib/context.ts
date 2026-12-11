import type { Role } from "@prisma/client";

/** Quién hace la operación. Todas las funciones de negocio lo reciben. */
export interface Ctx {
  userId: string;
  clinicId: string;
  role: Role;
  ip?: string | null;
}
