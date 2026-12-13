// «En bloques» dentro de una pantalla: cada parte se carga por separado. Si una falla (p. ej. las facturas),
// esa parte muestra un aviso y el resto de la pantalla funciona (auditoría de estabilidad; anna 13/12:
// «que si algo falla no falle todo»).
//
// Seguridad clínica: lo que depende de varias partes (registrar una inyección necesita avisos, consentimientos,
// lotes y médicos) solo se ofrece si TODAS esas partes se han cargado. Ante la duda, no se ofrece.
import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { faultInjectionAllowed } from "./fault-switch";
import { safeErrorSummary } from "./safe-error";

export type Loaded<T> = { ok: true; value: T } | { ok: false; section: string; ref: string };

/**
 * Fallos simulados para las pruebas: la lista va en la cookie «clinicsuite_fallos» (p. ej. «facturas,fotos»)
 * o en CLINICSUITE_FALLOS. Solo funciona con CLINICSUITE_PERMITIR_FALLOS=1 y fuera de los servidores
 * (src/lib/fault-switch.ts: los compose lo fuerzan a «0» y la app no arranca si está encendido en un entorno
 * que no sea «pruebas»). Sin permiso no se lee ni la cookie.
 */
export async function simulatedFailure(section: string, env: Record<string, string | undefined> = process.env, cookieList?: string) {
  if (!faultInjectionAllowed(env)) return false;
  let list = env.CLINICSUITE_FALLOS ?? "";
  if (cookieList !== undefined) list += `,${cookieList}`;
  else {
    try {
      list += `,${(await cookies()).get("clinicsuite_fallos")?.value ?? ""}`;
    } catch { /* fuera de una petición (pruebas): solo la variable */ }
  }
  const decode = (x: string) => { try { return decodeURIComponent(x); } catch { return x; } }; // cookie rota ≠ página rota
  return list.split(",").map((x) => decode(x.trim())).includes(section);
}

/** Para pantallas enteras: simula que la pantalla falla (prueba de los error.tsx por sección). */
export async function pageFault(section: string) {
  if (await simulatedFailure(`pantalla:${section}`)) throw new Error(`Fallo simulado en la pantalla «${section}»`);
}

/** Carga una parte. Nunca lanza (salvo redirecciones, que son navegación, no fallos). */
export async function load<T>(section: string, fn: () => Promise<T>): Promise<Loaded<T>> {
  try {
    if (await simulatedFailure(section)) throw new Error(`Fallo simulado en «${section}»`);
    return { ok: true, value: await fn() };
  } catch (e) {
    if (isRedirectError(e)) throw e;
    const ref = randomBytes(4).toString("hex");
    // Al registro del servidor: sección, referencia y tipo de error. Sin datos de pacientes.
    // Solo tipo y código (P2002, SQLSTATE…): los errores de Prisma/PostgreSQL citan argumentos (revisión PR 21, B1).
    console.error(`[bloque] «${section}» falló (ref ${ref}): ${safeErrorSummary(e)}`);
    return { ok: false, section, ref };
  }
}

/** Valor si se cargó; si no, el de reserva (solo para mostrar «vacío», nunca para decidir algo clínico). */
export const valueOr = <T>(r: Loaded<T>, fallback: T): T => (r.ok ? r.value : fallback);

/** ¿Se cargaron todas? */
export const allOk = (...rs: Loaded<unknown>[]) => rs.every((r) => r.ok);

/** Las que fallaron, para decir qué falta. */
export const failed = (...rs: Loaded<unknown>[]) => rs.filter((r): r is Extract<Loaded<unknown>, { ok: false }> => !r.ok);
