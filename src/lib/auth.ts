// Inicio de sesión en dos pasos: contraseña y código de la app (doble factor obligatorio).
// Las sesiones viven en la base de datos (sin JWT): se pueden revocar al instante.
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { db } from "./db";
import { decrypt, encrypt, sha256 } from "./crypto";
import { generateSecret, otpauthUri, verifyCode } from "./totp";
import type { Ctx } from "./context";
import { BusinessError } from "./errors";

export const SESSION_HOURS = 10;
/** Tiempo para completar el doble factor tras la contraseña. */
const PENDING_MINUTES = 10;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export const PASSWORD_MIN = 12;

export async function hashPassword(pw: string) {
  if (pw.length < PASSWORD_MIN) throw new BusinessError(`La contraseña debe tener al menos ${PASSWORD_MIN} caracteres`);
  return bcrypt.hash(pw, 12);
}

export class LoginError extends Error {}

async function recentFailures(clinicId: string, userId: string, action: string) {
  const since = new Date(Date.now() - LOCK_MINUTES * 60_000);
  return db.auditLog.count({ where: { clinicId, action, entityId: userId, createdAt: { gte: since } } });
}

async function logAuth(user: { id: string; clinicId: string }, action: string, ip?: string | null) {
  await db.auditLog.create({ data: { clinicId: user.clinicId, userId: user.id, action, entity: "User", entityId: user.id, ip } });
}

/**
 * Paso 1: contraseña. Devuelve un token de sesión PENDIENTE: no da acceso a nada hasta
 * superar el doble factor (o configurarlo si es la primera vez).
 */
export async function login(email: string, password: string, ip?: string | null) {
  const user = await db.user.findUnique({ where: { email: email.toLowerCase().trim() } });

  if (user && (await recentFailures(user.clinicId, user.id, "auth.login_failed")) >= MAX_FAILED) {
    throw new LoginError("Cuenta bloqueada temporalmente. Prueba en 15 minutos.");
  }

  // Compara siempre (aunque no exista el usuario) para no revelar qué emails existen por el tiempo de respuesta.
  const ok = await bcrypt.compare(password, user?.passwordHash ?? "$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva");
  if (!user || !ok || !user.active) {
    if (user) await logAuth(user, "auth.login_failed", ip);
    throw new LoginError("Email o contraseña incorrectos");
  }

  const token = randomBytes(32).toString("base64url");
  await db.session.create({
    data: { tokenHash: sha256(token), userId: user.id, ip, expiresAt: new Date(Date.now() + PENDING_MINUTES * 60_000) },
  });
  await logAuth(user, "auth.password_ok", ip);
  return { token, needsEnrollment: !user.totpSecret };
}

/** Sesión válida (completa o pendiente del doble factor). */
export async function sessionFromToken(token: string | undefined | null) {
  if (!token) return null;
  const s = await db.session.findUnique({ where: { tokenHash: sha256(token) }, include: { user: true } });
  if (!s || s.expiresAt < new Date() || !s.user.active) return null;
  return s;
}

type PendingSession = NonNullable<Awaited<ReturnType<typeof sessionFromToken>>>;

async function promote(s: PendingSession, ip?: string | null) {
  await db.session.update({
    where: { id: s.id },
    data: { mfaVerified: true, pendingTotpSecret: null, expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000) },
  });
  await logAuth(s.user, "auth.login", ip);
}

async function failMfa(s: PendingSession, ip?: string | null): Promise<never> {
  await logAuth(s.user, "auth.mfa_failed", ip);
  if ((await recentFailures(s.user.clinicId, s.user.id, "auth.mfa_failed")) >= MAX_FAILED) {
    await db.session.deleteMany({ where: { userId: s.user.id, mfaVerified: false } });
    throw new LoginError("Demasiados códigos incorrectos. Vuelve a iniciar sesión dentro de 15 minutos.");
  }
  throw new LoginError("Código incorrecto");
}

/** Paso 2: código de la app. Un código ya usado no vale otra vez. */
export async function verifyMfa(token: string, code: string, ip?: string | null) {
  const s = await sessionFromToken(token);
  if (!s || s.mfaVerified) throw new LoginError("La sesión ha caducado. Vuelve a iniciar sesión.");
  if (!s.user.totpSecret) throw new LoginError("Primero configura el doble factor");
  if ((await recentFailures(s.user.clinicId, s.user.id, "auth.mfa_failed")) >= MAX_FAILED) {
    throw new LoginError("Cuenta bloqueada temporalmente. Prueba en 15 minutos.");
  }
  const step = verifyCode(decrypt(s.user.totpSecret), code);
  if (step === null || (s.user.totpLastStep !== null && step <= s.user.totpLastStep)) return failMfa(s, ip);
  // Marca atómica del intervalo usado: si dos peticiones llegan a la vez con el mismo código, solo una gana.
  const { count } = await db.user.updateMany({
    where: { id: s.user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
    data: { totpLastStep: step },
  });
  if (count === 0) return failMfa(s, ip);
  await promote(s, ip);
}

/** Primera vez: propone un secreto nuevo (guardado cifrado en la sesión pendiente) y devuelve el QR. */
export async function startEnrollment(token: string) {
  const s = await sessionFromToken(token);
  if (!s || s.mfaVerified) throw new LoginError("La sesión ha caducado. Vuelve a iniciar sesión.");
  if (s.user.totpSecret) throw new LoginError("El doble factor ya está configurado");
  let secret = s.pendingTotpSecret ? decrypt(s.pendingTotpSecret) : null;
  if (!secret) {
    secret = generateSecret();
    await db.session.update({ where: { id: s.id }, data: { pendingTotpSecret: encrypt(secret) } });
  }
  return { secret, uri: otpauthUri(secret, s.user.email) };
}

/** Primera vez: el usuario demuestra que su app genera bien los códigos y queda activado. */
export async function confirmEnrollment(token: string, code: string, ip?: string | null) {
  const s = await sessionFromToken(token);
  if (!s || s.mfaVerified || !s.pendingTotpSecret) throw new LoginError("La sesión ha caducado. Vuelve a iniciar sesión.");
  if (s.user.totpSecret) throw new LoginError("El doble factor ya está configurado");
  const secret = decrypt(s.pendingTotpSecret);
  const step = verifyCode(secret, code);
  if (step === null) return failMfa(s, ip);
  await db.user.update({ where: { id: s.user.id }, data: { totpSecret: encrypt(secret), totpLastStep: step } });
  await logAuth(s.user, "auth.mfa_enrolled", ip);
  await promote(s, ip);
}

export async function logout(token: string) {
  await db.session.deleteMany({ where: { tokenHash: sha256(token) } });
}

export function ctxFromSession(s: PendingSession, ip?: string | null): Ctx {
  return { userId: s.user.id, clinicId: s.user.clinicId, role: s.user.role, ip };
}
