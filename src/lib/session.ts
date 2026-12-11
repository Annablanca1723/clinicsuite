import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { ctxFromSession, sessionFromToken, SESSION_HOURS } from "./auth";
import { can, type Permission } from "./rbac";

export const COOKIE = "cs_session";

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
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_HOURS * 3600,
  });
}

export async function clientIp() {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}

/**
 * Para páginas y acciones: exige sesión COMPLETA (contraseña + doble factor),
 * el permiso indicado y, si dirección puso una contraseña inicial, que se cambie antes de seguir.
 */
export async function requireCtx(perm?: Permission, opts: { allowPasswordChangePending?: boolean } = {}) {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (!s.mfaVerified) redirect(s.user.totpSecret ? "/login/codigo" : "/login/configurar");
  if (s.user.mustChangePassword && !opts.allowPasswordChangePending) redirect("/cuenta?cambiar=1");
  if (perm && !can(s.user.role, perm)) redirect("/?denegado=1");
  return { ctx: ctxFromSession(s, await clientIp()), user: s.user };
}
