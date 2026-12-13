import "server-only";
import { notFound } from "next/navigation";
import { NotFoundError } from "./errors";

/**
 * Para las pantallas que abren algo por su id: si no existe (o es de otra clínica, que para quien
 * pregunta es lo mismo), se muestra «No encontrado» en vez de la pantalla de error (2ª ronda N3).
 */
export async function orNotFound<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof NotFoundError) notFound();
    throw e;
  }
}
