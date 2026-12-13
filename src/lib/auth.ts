// Inicio de sesión en dos pasos: contraseña y código de la app (doble factor obligatorio).
// Las sesiones viven en la base de datos (sin JWT): se pueden revocar al instante.
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { db } from "./db";
import { decrypt, encrypt, sha256 } from "./crypto";
import { generateSecret, otpauthUri, verifyCode } from "./totp";
import { clearAttempts, purgeExpiredThrottles, reserveAttempt, throttleKey } from "./throttle";
import { checkPassword, PASSWORD_MIN } from "./password-policy";
import { hashCode, normalizeCode, readableCode } from "./codes";
import type { Ctx } from "./context";
import { BusinessError } from "./errors";
import { physicianFlag } from "./rbac";

export { PASSWORD_MIN };
export const SESSION_HOURS = 10;
/** Cierre automático tras este tiempo sin actividad (puestos compartidos en recepción y consulta). */
export const IDLE_MINUTES = 30;
/** Tiempo para completar el doble factor tras la contraseña. */
const PENDING_MINUTES = 10;
/** La contraseña inicial y el código de activación que da dirección caducan. */
export const INITIAL_CREDENTIAL_HOURS = 72;
export const RECOVERY_CODES = 10;

/** Mensaje único para cualquier fallo de contraseña: no revela si la cuenta existe o está bloqueada. */
const GENERIC_LOGIN_ERROR = "Email o contraseña incorrectos. Tras 5 intentos el acceso se bloquea 15 minutos.";
const DUMMY_HASH = "$2b$12$2y/CiBMbYsyUHQTj.sqqFe5HfR.nxbYr/aUyP.zy.JQakdKo5tqKW"; // hash real de coste 12

export async function hashPassword(pw: string, context: string[] = []) {
  checkPassword(pw, context);
  return bcrypt.hash(pw, 12);
}

export class LoginError extends Error {}

const newToken = () => randomBytes(32).toString("base64url");

async function logAuth(user: { id: string; clinicId: string }, action: string, ip?: string | null, detail?: object) {
  await db.auditLog.create({ data: { clinicId: user.clinicId, userId: user.id, action, entity: "User", entityId: user.id, ip, detail } });
}

/**
 * Paso 1: contraseña. Devuelve un token de sesión PENDIENTE: no da acceso a nada hasta
 * superar el doble factor (o activarlo con el código que entrega dirección).
 * El intento se reserva de forma atómica ANTES de comprobar nada.
 */
export async function login(email: string, password: string, ip?: string | null) {
  const key = throttleKey("pw", email);
  const allowed = await reserveAttempt(key);
  const user = await db.user.findUnique({ where: { email: email.toLowerCase().trim() } });
  // bcrypt siempre, exista o no la cuenta y esté o no bloqueada: mismo tiempo de respuesta.
  const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);

  if (!allowed || !user || !ok || !user.active) {
    if (user) await logAuth(user, allowed ? "auth.login_failed" : "auth.login_blocked", ip);
    throw new LoginError(GENERIC_LOGIN_ERROR);
  }
  if (user.mustChangePassword && user.passwordSetAt < new Date(Date.now() - INITIAL_CREDENTIAL_HOURS * 3600_000)) {
    await logAuth(user, "auth.initial_password_expired", ip);
    throw new LoginError("Tu contraseña inicial ha caducado. Pide a dirección una nueva.");
  }
  await clearAttempts(key);
  // De vez en cuando, limpieza de ventanas de intentos caducadas (también de emails inexistentes).
  if (Math.random() < 0.02) await purgeExpiredThrottles();

  // Limpieza de sesiones caducadas de este usuario.
  await db.session.deleteMany({ where: { userId: user.id, expiresAt: { lt: new Date() } } });

  const token = newToken();
  await db.session.create({
    data: { tokenHash: sha256(token), userId: user.id, ip, expiresAt: new Date(Date.now() + PENDING_MINUTES * 60_000) },
  });
  await logAuth(user, "auth.password_ok", ip);
  return { token, needsEnrollment: !user.totpSecret };
}

/** Sesión válida (completa o pendiente del doble factor). Las completas caducan por inactividad. */
export async function sessionFromToken(token: string | undefined | null) {
  if (!token) return null;
  const s = await db.session.findUnique({ where: { tokenHash: sha256(token) }, include: { user: { include: { clinic: { select: { edition: true, name: true } } } } } });
  if (!s || s.expiresAt < new Date() || !s.user.active) return null;
  if (s.mfaVerified && s.lastSeenAt < new Date(Date.now() - IDLE_MINUTES * 60_000)) {
    await db.session.deleteMany({ where: { id: s.id } });
    return null;
  }
  return s;
}

/** Marca actividad (como mucho una escritura por minuto). */
export async function touchSession(s: { id: string; lastSeenAt: Date }) {
  if (Date.now() - s.lastSeenAt.getTime() > 60_000) {
    await db.session.updateMany({ where: { id: s.id }, data: { lastSeenAt: new Date() } });
  }
}

type PendingSession = NonNullable<Awaited<ReturnType<typeof sessionFromToken>>>;

/** Al superar el doble factor se emite un token NUEVO (el de la sesión pendiente deja de valer). */
async function promote(s: PendingSession, ip?: string | null, extra: { pendingRecoveryCodes?: string } = {}) {
  const token = newToken();
  await db.session.update({
    where: { id: s.id },
    data: {
      tokenHash: sha256(token), mfaVerified: true, pendingTotpSecret: null, lastSeenAt: new Date(),
      expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000), ...extra,
    },
  });
  await logAuth(s.user, "auth.login", ip);
  return token;
}

async function pendingSession(token: string) {
  const s = await sessionFromToken(token);
  if (!s || s.mfaVerified) throw new LoginError("La sesión ha caducado. Vuelve a iniciar sesión.");
  return s;
}

async function reserveMfa(s: PendingSession, ip?: string | null) {
  if (!(await reserveAttempt(throttleKey("mfa", s.user.id)))) {
    await db.session.deleteMany({ where: { userId: s.user.id, mfaVerified: false } });
    await logAuth(s.user, "auth.mfa_blocked", ip);
    throw new LoginError("Demasiados códigos incorrectos. Vuelve a iniciar sesión dentro de 15 minutos.");
  }
}

async function failMfa(s: PendingSession, ip?: string | null): Promise<never> {
  await logAuth(s.user, "auth.mfa_failed", ip);
  throw new LoginError("Código incorrecto");
}

/**
 * Paso 2: código de la app, o un código de recuperación (formato XXXX-XXXX-XXXX).
 * Devuelve el token nuevo de la sesión completa.
 */
export async function verifyMfa(token: string, code: string, ip?: string | null) {
  const s = await pendingSession(token);
  if (!s.user.totpSecret) throw new LoginError("Primero activa el doble factor");
  await reserveMfa(s, ip);

  const clean = code.replace(/\s/g, "");
  if (/^\d{6}$/.test(clean)) {
    const step = verifyCode(decrypt(s.user.totpSecret), clean);
    if (step === null || (s.user.totpLastStep !== null && step <= s.user.totpLastStep)) return failMfa(s, ip);
    // Marca atómica del intervalo usado: si dos peticiones llegan con el mismo código, solo una gana.
    const { count } = await db.user.updateMany({
      where: { id: s.user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
      data: { totpLastStep: step },
    });
    if (count === 0) return failMfa(s, ip);
  } else {
    // Código de recuperación: se consume de forma atómica.
    const { count } = await db.recoveryCode.updateMany({
      where: { userId: s.user.id, codeHash: hashCode(clean), usedAt: null },
      data: { usedAt: new Date() },
    });
    if (count === 0) return failMfa(s, ip);
    const left = await db.recoveryCode.count({ where: { userId: s.user.id, usedAt: null } });
    await logAuth(s.user, "auth.recovery_code_used", ip, { left });
  }
  await clearAttempts(throttleKey("mfa", s.user.id));
  return promote(s, ip);
}

/**
 * Activación del doble factor: solo con el código de activación de un solo uso que da dirección
 * en persona (al dar de alta o al restablecer). La contraseña sola NO basta para registrar un móvil.
 */
export async function startEnrollment(token: string) {
  const s = await pendingSession(token);
  if (s.user.totpSecret) throw new LoginError("El doble factor ya está activado");
  let secret = s.pendingTotpSecret ? decrypt(s.pendingTotpSecret) : null;
  if (!secret) {
    secret = generateSecret();
    await db.session.update({ where: { id: s.id }, data: { pendingTotpSecret: encrypt(secret) } });
  }
  return { secret, uri: otpauthUri(secret, s.user.email) };
}

function newRecoveryCodes() {
  return Array.from({ length: RECOVERY_CODES }, () => readableCode(3));
}

async function storeRecoveryCodes(userId: string, codes: string[]) {
  await db.$transaction([
    db.recoveryCode.deleteMany({ where: { userId } }),
    db.recoveryCode.createMany({ data: codes.map((c) => ({ userId, codeHash: hashCode(c) })) }),
  ]);
}

export async function confirmEnrollment(token: string, activationCode: string, code: string, ip?: string | null) {
  const s = await pendingSession(token);
  if (s.user.totpSecret) throw new LoginError("El doble factor ya está activado");
  if (!s.pendingTotpSecret) throw new LoginError("La sesión ha caducado. Vuelve a iniciar sesión.");
  await reserveMfa(s, ip);

  const activationOk =
    !!s.user.activationCodeHash &&
    !!s.user.activationExpiresAt &&
    s.user.activationExpiresAt > new Date() &&
    s.user.activationCodeHash === hashCode(normalizeCode(activationCode));
  if (!activationOk) {
    await logAuth(s.user, "auth.activation_failed", ip);
    throw new LoginError("Código de activación incorrecto o caducado. Pídeselo a dirección.");
  }
  const secret = decrypt(s.pendingTotpSecret);
  const step = verifyCode(secret, code);
  if (step === null) return failMfa(s, ip);

  // Activación atómica: el código de activación solo sirve una vez.
  const { count } = await db.user.updateMany({
    where: { id: s.user.id, totpSecret: null, activationCodeHash: s.user.activationCodeHash },
    data: { totpSecret: encrypt(secret), totpLastStep: step, activationCodeHash: null, activationExpiresAt: null },
  });
  if (count === 0) throw new LoginError("El código de activación ya se ha usado");
  const codes = newRecoveryCodes();
  await storeRecoveryCodes(s.user.id, codes);
  await clearAttempts(throttleKey("mfa", s.user.id));
  await logAuth(s.user, "auth.mfa_enrolled", ip);
  // Los códigos de recuperación se muestran una sola vez tras entrar.
  return promote(s, ip, { pendingRecoveryCodes: sealOnce(codes.join("\n")) });
}

/** Genera códigos de recuperación nuevos (anula los anteriores) y los deja para mostrarlos una vez. */
export async function regenerateRecoveryCodes(ctx: Ctx, sessionId: string, currentPassword: string) {
  // Pide la contraseña: una sesión abierta y desatendida no basta para llevarse códigos nuevos.
  const user = await db.user.findUniqueOrThrow({ where: { id: ctx.userId } });
  const key = throttleKey("pwchange", user.id);
  if (!(await reserveAttempt(key))) throw new BusinessError("Demasiados intentos. Prueba dentro de 15 minutos.");
  if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
    await logAuth(user, "auth.recovery_codes_denied", ctx.ip);
    throw new BusinessError("La contraseña no es correcta");
  }
  await clearAttempts(key);
  const codes = newRecoveryCodes();
  await storeRecoveryCodes(ctx.userId, codes);
  await db.session.update({ where: { id: sessionId }, data: { pendingRecoveryCodes: sealOnce(codes.join("\n")) } });
  await db.auditLog.create({ data: { clinicId: ctx.clinicId, userId: ctx.userId, action: "auth.recovery_codes_regenerated", entity: "User", entityId: ctx.userId } });
}

/**
 * Códigos pendientes de mostrar. Se ven hasta que la persona confirma que los ha guardado
 * (clearPendingRecoveryCodes) o pasan 10 minutos. Recargar la página no los pierde.
 */
export async function pendingRecoveryCodes(sessionId: string): Promise<string[] | null> {
  const s = await db.session.findUnique({ where: { id: sessionId }, select: { pendingRecoveryCodes: true } });
  const text = openOnce(s?.pendingRecoveryCodes);
  if (!text && s?.pendingRecoveryCodes) await clearPendingRecoveryCodes(sessionId);
  return text ? text.split("\n") : null;
}

export async function clearPendingRecoveryCodes(sessionId: string) {
  await db.session.updateMany({ where: { id: sessionId }, data: { pendingRecoveryCodes: null } });
}

export async function remainingRecoveryCodes(userId: string) {
  return db.recoveryCode.count({ where: { userId, usedAt: null } });
}

/** Código de activación nuevo para un usuario (alta o restablecimiento). Se muestra una sola vez a dirección. */
export function newActivation() {
  const code = readableCode(3);
  return { code, hash: hashCode(code), expiresAt: new Date(Date.now() + INITIAL_CREDENTIAL_HOURS * 3600_000) };
}

export async function logout(token: string) {
  await db.session.deleteMany({ where: { tokenHash: sha256(token) } });
}

export function ctxFromSession(s: PendingSession, ip?: string | null): Ctx {
  return { userId: s.user.id, clinicId: s.user.clinicId, role: s.user.role, edition: s.user.clinic.edition, physician: physicianFlag(s.user), ip };
}

/** Un dato que se muestra en pantalla un rato corto: cifrado y con caducidad dentro del propio valor. */
const ONCE_MINUTES = 10;
function sealOnce(text: string) {
  return encrypt(JSON.stringify({ exp: Date.now() + ONCE_MINUTES * 60_000, text }));
}
function openOnce(sealed: string | null | undefined): string | null {
  if (!sealed) return null;
  const { exp, text } = JSON.parse(decrypt(sealed)) as { exp: number; text: string };
  return exp > Date.now() ? text : null;
}

/**
 * Aviso para la propia sesión (p. ej. el código de activación que se entrega en persona):
 * nunca en la URL ni en una cookie. Se ve hasta que se oculta o pasan 10 minutos.
 */
export async function setNotice(sessionId: string, text: string) {
  await db.session.update({ where: { id: sessionId }, data: { pendingNotice: sealOnce(text) } });
}

export async function readNotice(sessionId: string): Promise<string | null> {
  const s = await db.session.findUnique({ where: { id: sessionId }, select: { pendingNotice: true } });
  const text = openOnce(s?.pendingNotice);
  if (!text && s?.pendingNotice) await clearNotice(sessionId);
  return text;
}

export async function clearNotice(sessionId: string) {
  await db.session.updateMany({ where: { id: sessionId }, data: { pendingNotice: null } });
}
