import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { ctxFromSession, sessionFromToken, SESSION_HOURS, touchSession } from "./auth";
import { can, physicianFlag, type Permission } from "./rbac";

const PROD = process.env.NODE_ENV === "production";
// En producción, prefijo __Host-: el navegador solo la acepta con HTTPS, sin dominio y en la raíz.
export const COOKIE = PROD ? "__Host-cs_session" : "cs_session";

/**
 * Sesión del navegador, COMPLETA O PENDIENTE del doble factor. Solo para las páginas de login
 * y para requireCtx: una prueba de arquitectura impide usarla en otras páginas.
 */
export const currentSession = cache(async () => {
  const token = (await cookies()).get(COOKIE)?.value;
  return sessionFromToken(token);
});

export async function sessionToken() {
  return (await cookies()).get(COOKIE)?.value ?? null;
}

export async function setSessionCookie(token: string) {
  (await cookies()).set(COOKIE, token, {
    httpOnly: true,
    secure: PROD,
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_HOURS * 3600,
  });
}

/**
 * IP del cliente para el registro de accesos. Solo se confía en las entradas de X-Forwarded-For
 * que añaden nuestros propios proxies (TRUSTED_PROXY_HOPS, por defecto 1: el balanceador).
 * La primera entrada la puede escribir el cliente, así que no se usa.
 */
export async function clientIp() {
  const hops = Number(process.env.TRUSTED_PROXY_HOPS ?? 1);
  if (hops <= 0) return null;
  const xff = (await headers()).get("x-forwarded-for");
  if (!xff) return null;
  const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
  return parts[parts.length - hops] ?? null;
}

/**
 * Para páginas y acciones: exige sesión COMPLETA (contraseña + doble factor), activa,
 * el permiso indicado y, si dirección puso una contraseña inicial, que se cambie antes de seguir.
 */
export async function requireCtx(perm?: Permission, opts: { allowPasswordChangePending?: boolean } = {}) {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (!s.mfaVerified) redirect(s.user.totpSecret ? "/login/codigo" : "/login/configurar");
  await touchSession(s);
  if (s.user.mustChangePassword && !opts.allowPasswordChangePending) redirect("/cuenta?cambiar=1");
  if (perm && !can({ role: s.user.role, edition: s.user.clinic.edition, physician: physicianFlag(s.user) }, perm)) redirect("/?denegado=1");
  return { ctx: ctxFromSession(s, await clientIp()), user: s.user, sessionId: s.id };
}
