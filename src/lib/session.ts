import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { ctxFromSession, sessionFromToken } from "./auth";
import { can, type Permission } from "./rbac";

export const COOKIE = "cs_session";

export const currentSession = cache(async () => {
  const token = (await cookies()).get(COOKIE)?.value;
  return sessionFromToken(token);
});

export async function clientIp() {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}

/** Para páginas y acciones: exige sesión (y permiso si se indica) y devuelve el contexto. */
export async function requireCtx(perm?: Permission) {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (perm && !can(s.user.role, perm)) redirect("/?denegado=1");
  return { ctx: ctxFromSession(s, await clientIp()), user: s.user };
}
