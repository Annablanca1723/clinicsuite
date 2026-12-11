import "server-only";
import { redirect } from "next/navigation";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { ForbiddenError } from "./rbac";
import { BusinessError, NotFoundError } from "./errors";

/** Ejecuta una acción; si falla por una regla de negocio, vuelve a la página con el mensaje. */
export async function run<T>(back: string, fn: () => Promise<T>, done?: string | ((result: T) => string)) {
  let result: T;
  try {
    result = await fn();
  } catch (e) {
    if (isRedirectError(e)) throw e;
    const known = e instanceof BusinessError || e instanceof NotFoundError || e instanceof ForbiddenError;
    const msg = known ? (e as Error).message : e instanceof Error && e.name === "ZodError" ? "Revisa los datos del formulario" : "Error inesperado";
    if (!known) console.error(e);
    redirect(withParam(back, "error", msg));
  }
  redirect(typeof done === "function" ? done(result) : (done ?? withParam(back, "ok", "1")));
}

export function withParam(url: string, key: string, value: string) {
  const [path, qs] = url.split("?");
  const p = new URLSearchParams(qs);
  p.set(key, value);
  return `${path}?${p.toString()}`;
}

export const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" ? v : "";
};
export const optStr = (f: FormData, k: string) => str(f, k).trim() || null;
