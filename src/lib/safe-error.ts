// Resumen de un error apto para el registro del servidor (logs) y para la tabla Job: NUNCA con datos de pacientes.
//
// Los errores de Prisma y de PostgreSQL citan en su mensaje la consulta con sus argumentos o el valor que no se
// pudo convertir (un apellido buscado, una fecha, una nota…). El registro no está cifrado ni pasa por el registro
// de accesos (nLPD art. 8, secreto médico), así que de un error ajeno solo guardamos el tipo y el código.
// Revisión PR 21, B1.
import { CircuitOpenError } from "./circuit";
import { BusinessError, NotFoundError } from "./errors";
import { UnsafeConfigError } from "./fault-switch";
import { ForbiddenError } from "./rbac";
import { BlobNotFoundError } from "./storage-errors";
import { StreamIntegrityError } from "./stream-crypto";

/** Nuestras clases de error: sus mensajes están escritos a mano y no llevan datos de pacientes. */
const OWN_ERRORS: (abstract new (...a: never[]) => Error)[] = [
  BusinessError, NotFoundError, ForbiddenError, CircuitOpenError, BlobNotFoundError, StreamIntegrityError,
  UnsafeConfigError,
];
/** Errores del propio Node con mensaje fijo (AbortSignal.timeout / abort). */
const FIXED_MESSAGE_NAMES = new Set(["TimeoutError", "AbortError"]);

const isDomException = (e: unknown): boolean => typeof DOMException !== "undefined" && e instanceof DOMException;

const SQLSTATE = /^[0-9A-Z]{5}$/;
const PRISMA_CODE = /^P\d{4}$/;

/** Código seguro: P2002, P2024… de Prisma, o el SQLSTATE de PostgreSQL (23505, 57014…). */
function safeCode(e: Error): string | undefined {
  const x = e as Error & { code?: unknown; meta?: { code?: unknown } };
  const parts: string[] = [];
  if (typeof x.code === "string" && (PRISMA_CODE.test(x.code) || SQLSTATE.test(x.code))) parts.push(x.code);
  if (typeof x.meta?.code === "string" && SQLSTATE.test(x.meta.code)) parts.push(x.meta.code);
  return parts.length ? parts.join("/") : undefined;
}

/** Nombre del error (solo letras y números: un nombre no puede colar datos). */
const safeName = (e: Error) => (/^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(e.name) ? e.name : "Error");

export function isOwnError(e: unknown): boolean {
  return e instanceof Error && OWN_ERRORS.some((C) => e instanceof C);
}

/**
 * «NombreDelError [código]: mensaje», con el mensaje solo si es de nuestras clases. Para el resto, solo nombre y
 * código: lo que hace falta para depurar lo dan además la sección y la referencia de quien lo registra.
 */
export function safeErrorSummary(e: unknown, extraSafe: (e: Error) => boolean = () => false): string {
  if (!(e instanceof Error)) return typeof e === "string" || typeof e === "number" ? "Valor lanzado (no Error)" : "Error desconocido";
  const code = safeCode(e);
  const head = `${safeName(e)}${code ? ` [${code}]` : ""}`;
  const messageIsSafe = isOwnError(e) || extraSafe(e) || (isDomException(e) && FIXED_MESSAGE_NAMES.has(e.name));
  return messageIsSafe ? `${head}: ${e.message}` : head;
}
