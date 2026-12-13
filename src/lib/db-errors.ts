// Traducir a mensajes las reglas que impone la base de datos («lo que no puede pasar lo impide la base»).
import { Prisma } from "@prisma/client";

/** Nombre de la restricción de la base que ha impedido la escritura (único, EXCLUDE, CHECK), o null. */
export function violatedConstraint(e: unknown): string | null {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    const target = (e.meta as { target?: unknown; constraint?: unknown } | undefined) ?? {};
    if (typeof target.constraint === "string") return target.constraint;
  }
  if (e instanceof Error) {
    // Prisma no siempre trae el nombre en `meta` (p. ej. EXCLUDE, código 23P01): viene en el texto, a veces con \".
    const m = /(?:constraint|restricción) [«\\"]*([A-Za-z0-9_]+)/.exec(e.message);
    if (m) return m[1];
  }
  return null;
}
