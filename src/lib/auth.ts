// Inicio de sesión y sesiones en base de datos (sin JWT: una sesión se puede revocar al instante).
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { db } from "./db";
import { sha256 } from "./crypto";
import type { Ctx } from "./context";

export const SESSION_HOURS = 10;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export async function hashPassword(pw: string) {
  if (pw.length < 12) throw new Error("La contraseña debe tener al menos 12 caracteres");
  return bcrypt.hash(pw, 12);
}

export class LoginError extends Error {}

/** Devuelve el token de sesión (para la cookie). Bloquea tras 5 intentos fallidos en 15 min. */
export async function login(email: string, password: string, ip?: string | null) {
  const user = await db.user.findUnique({ where: { email: email.toLowerCase().trim() } });
  const since = new Date(Date.now() - LOCK_MINUTES * 60_000);

  if (user) {
    const failed = await db.auditLog.count({
      where: { clinicId: user.clinicId, action: "auth.login_failed", entityId: user.id, createdAt: { gte: since } },
    });
    if (failed >= MAX_FAILED) throw new LoginError("Cuenta bloqueada temporalmente. Prueba en 15 minutos.");
  }

  // Compara siempre (aunque no exista el usuario) para no revelar qué emails existen por el tiempo de respuesta.
  const ok = await bcrypt.compare(password, user?.passwordHash ?? "$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva");
  if (!user || !ok || !user.active) {
    if (user) {
      await db.auditLog.create({
        data: { clinicId: user.clinicId, userId: user.id, action: "auth.login_failed", entity: "User", entityId: user.id, ip },
      });
    }
    throw new LoginError("Email o contraseña incorrectos");
  }

  const token = randomBytes(32).toString("base64url");
  await db.session.create({
    data: { tokenHash: sha256(token), userId: user.id, ip, expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000) },
  });
  await db.auditLog.create({
    data: { clinicId: user.clinicId, userId: user.id, action: "auth.login", entity: "User", entityId: user.id, ip },
  });
  return token;
}

export async function sessionFromToken(token: string | undefined | null) {
  if (!token) return null;
  const s = await db.session.findUnique({ where: { tokenHash: sha256(token) }, include: { user: true } });
  if (!s || s.expiresAt < new Date() || !s.user.active) return null;
  return s;
}

export async function logout(token: string) {
  await db.session.deleteMany({ where: { tokenHash: sha256(token) } });
}

export function ctxFromSession(s: NonNullable<Awaited<ReturnType<typeof sessionFromToken>>>, ip?: string | null): Ctx {
  return { userId: s.user.id, clinicId: s.user.clinicId, role: s.user.role, ip };
}
