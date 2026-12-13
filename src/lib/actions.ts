import "server-only";
import { redirect } from "next/navigation";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { ForbiddenError } from "./rbac";
import { Prisma } from "@prisma/client";
import { BusinessError, NotFoundError } from "./errors";
import { db } from "./db";

type Done<T> = string | ((result: T) => string);

/** Ejecuta la acción y devuelve adónde ir: la página con «Guardado» o con el mensaje del error. */
async function outcome<T>(back: string, fn: () => Promise<T>, done?: Done<T>): Promise<{ ok: boolean; url: string }> {
  let result: T;
  try {
    result = await fn();
  } catch (e) {
    if (isRedirectError(e)) throw e;
    const known = e instanceof BusinessError || e instanceof NotFoundError || e instanceof ForbiddenError;
    const msg = known ? (e as Error).message : e instanceof Error && e.name === "ZodError" ? "Revisa los datos del formulario" : "Error inesperado";
    if (!known) console.error(e);
    return { ok: false, url: withParam(withParam(back, "error", msg), "t", String(Date.now())) };
  }
  return { ok: true, url: typeof done === "function" ? done(result) : (done ?? withParam(withParam(back, "ok", "1"), "t", String(Date.now()))) };
}

/** Ejecuta una acción; si falla por una regla de negocio, vuelve a la página con el mensaje. */
export async function run<T>(back: string, fn: () => Promise<T>, done?: Done<T>) {
  redirect((await outcome(back, fn, done)).url);
}

const ONCE_TTL_MS = 24 * 3600_000;

/**
 * Como run(), pero cada envío de formulario se procesa UNA vez (2ª ronda de pruebas N2: doble clic).
 * El navegador manda una clave «_once» (components/form-guard.tsx); si la misma clave llega otra vez,
 * no se vuelve a ejecutar nada y se lleva a la misma página de resultado. Sin clave (sin JavaScript),
 * se comporta como run().
 *
 * OJO: la acción (fn) no debe llamar a redirect() por dentro: la clave se quedaría sin resultado y un
 * envío repetido no sabría adónde ir durante 24 h. Las redirecciones van en `done` o después.
 */
export async function runOnce<T>(form: FormData, ctx: { userId: string }, back: string, fn: () => Promise<T>, done?: Done<T>) {
  const token = str(form, "_once");
  if (!/^[A-Za-z0-9-]{16,64}$/.test(token)) return run(back, fn, done);
  const key = `${ctx.userId}:${token}`;
  try {
    await db.formSubmission.create({ data: { key, userId: ctx.userId } });
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    // Repetido: se espera al resultado del primero (hasta 30 s: fotos con mala red) y se va allí.
    for (let i = 0; i < 60; i++) {
      const prev = await db.formSubmission.findUnique({ where: { key } });
      if (prev?.resultUrl) redirect(prev.resultUrl);
      if (!prev) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    // El primero sigue en marcha (o se cortó): se avisa en vez de dar a entender que no se guardó.
    redirect(withParam(withParam(back, "error", "Se está guardando el envío anterior: revisa en un momento si ya aparece antes de repetirlo"), "t", String(Date.now())));
  }
  const res = await outcome(back, fn, done);
  if (res.ok) {
    await db.formSubmission.update({ where: { key }, data: { resultUrl: res.url } });
    await db.formSubmission.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - ONCE_TTL_MS) } } });
  } else {
    // Falló: se puede volver a intentar con la misma clave (p. ej. tras corregir el dato).
    await db.formSubmission.delete({ where: { key } }).catch(() => undefined);
  }
  redirect(res.url);
}

export function withParam(url: string, key: string, value: string) {
  const [path, qs] = url.split("?");
  const p = new URLSearchParams(qs);
  if (key === "ok") p.delete("error");
  if (key === "error") p.delete("ok");
  p.set(key, value);
  return `${path}?${p.toString()}`;
}

export const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" ? v : "";
};
export const optStr = (f: FormData, k: string) => str(f, k).trim() || null;
