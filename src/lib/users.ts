// Gestión de usuarios de la clínica (solo dirección) y de la propia cuenta.
import bcrypt from "bcryptjs";
import { DOCTOR_NEEDS_GLN, GLN_INVALID, GLN_ONLY_DOCTOR, isValidGln } from "./gs1";
import { z } from "zod";
import { db } from "./db";
import { audit } from "./audit";
import { assertCan, EDITION_ROLES, GLN_VERIFICATION_VALID_MS, isPhysician, physicianFlag } from "./rbac";
import { BusinessError, NotFoundError } from "./errors";
import { hashPassword, newActivation } from "./auth";
import { clearAttempts, reserveAttempt, throttleKey } from "./throttle";
import type { Ctx } from "./context";

const roleSchema = z.enum(["OWNER", "DOCTOR", "NURSE", "THERAPIST", "RECEPTION"]);

export async function listUsers(ctx: Ctx) {
  assertCan(ctx, "settings.edit");
  return db.user.findMany({
    where: { clinicId: ctx.clinicId },
    select: { id: true, name: true, email: true, role: true, gln: true, glnVerifiedAt: true, active: true, totpSecret: true, activationExpiresAt: true, createdAt: true },
    orderBy: [{ active: "desc" }, { name: "asc" }],
  }).then((rows) => rows.map(({ totpSecret, ...u }) => ({ ...u, mfaConfigured: !!totpSecret })));
}

export const newUserInput = z.object({
  name: z.string().trim().min(2),
  email: z.string().trim().toLowerCase().email(),
  role: roleSchema,
  gln: z.string().trim().regex(/^\d{13}$/, "El GLN tiene 13 dígitos").refine(isValidGln, GLN_INVALID).optional().nullable().or(z.literal("").transform(() => null)),
  initialPassword: z.string(),
});

/**
 * Alta de usuario. Devuelve el CÓDIGO DE ACTIVACIÓN (se muestra una vez a dirección y se entrega
 * en persona). Contraseña inicial y código caducan a las 72 h. Sin el código no se puede registrar
 * un móvil, aunque se conozca la contraseña.
 */
export async function createUser(ctx: Ctx, input: z.input<typeof newUserInput>) {
  assertCan(ctx, "settings.edit");
  const d = newUserInput.parse(input);
  if (!EDITION_ROLES[ctx.edition].includes(d.role)) throw new BusinessError("Ese rol no existe en esta edición");
  // Ronda de 117 pruebas, 12: un «médico» sin GLN no es identificable como profesional sanitario.
  if (d.role === "DOCTOR" && !d.gln) throw new BusinessError(DOCTOR_NEEDS_GLN);
  // Revisión PR 28, G1: desde la aplicación nadie se da a sí mismo ni a otra cuenta de dirección un GLN (sería
  // la llave de las historias). Un médico nuevo queda «pendiente de comprobar en MedReg» y no ve datos de salud.
  if (d.gln && d.role !== "DOCTOR") throw new BusinessError(GLN_ONLY_DOCTOR);
  // El email es el identificador de acceso en toda la plataforma: mensaje neutro, sin decir de qué clínica es.
  if (await db.user.findUnique({ where: { email: d.email } })) throw new BusinessError("Ese email no se puede usar. Usa otro.");
  const passwordHash = await hashPassword(d.initialPassword, [d.email, d.name]);
  const act = newActivation();
  const u = await db.user.create({
    data: {
      clinicId: ctx.clinicId, name: d.name, email: d.email, role: d.role, gln: d.gln ?? null,
      passwordHash, mustChangePassword: true, passwordSetAt: new Date(),
      activationCodeHash: act.hash, activationExpiresAt: act.expiresAt,
    },
  });
  await audit(ctx, "user.create", "User", u.id, { role: d.role, ...(d.gln && { glnPendingVerification: true }) });
  return { user: u, activationCode: act.code };
}

async function clinicUser(ctx: Ctx, userId: string) {
  const u = await db.user.findFirst({ where: { id: userId, clinicId: ctx.clinicId } });
  if (!u) throw new NotFoundError("Usuario");
  return u;
}

/** Dar de baja no borra (el historial y la auditoría siguen apuntando a la persona): desactiva y cierra sus sesiones. */
export async function setUserActive(ctx: Ctx, userId: string, active: boolean) {
  assertCan(ctx, "settings.edit");
  if (userId === ctx.userId) throw new BusinessError("No puedes desactivarte a ti misma/o");
  const u = await clinicUser(ctx, userId);
  if (!active && u.role === "OWNER") {
    const owners = await db.user.count({ where: { clinicId: ctx.clinicId, role: "OWNER", active: true } });
    if (owners <= 1) throw new BusinessError("Tiene que quedar al menos una persona de dirección activa");
  }
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { active } }),
    ...(active ? [] : [db.session.deleteMany({ where: { userId } })]),
  ]);
  await audit(ctx, active ? "user.activate" : "user.deactivate", "User", userId);
}

export async function setUserRole(ctx: Ctx, userId: string, role: string) {
  assertCan(ctx, "settings.edit");
  const parsed = roleSchema.safeParse(role);
  if (!parsed.success || !EDITION_ROLES[ctx.edition].includes(parsed.data)) throw new BusinessError("Rol no válido");
  if (userId === ctx.userId) throw new BusinessError("No puedes cambiar tu propio rol");
  const u = await clinicUser(ctx, userId);
  if (parsed.data === "DOCTOR" && !u.gln) throw new BusinessError(DOCTOR_NEEDS_GLN);
  // Revisión PR 28, G3: el GLN que ya tenía (datos antiguos) también tiene que ser válido.
  if (parsed.data === "DOCTOR" && !isValidGln(u.gln!)) throw new BusinessError(GLN_INVALID);
  const wasPhysician = isPhysician({ role: u.role, physician: physicianFlag(u) });
  const willBePhysician = isPhysician({ role: parsed.data, physician: physicianFlag(u) });
  if (u.role === "OWNER" && parsed.data !== "OWNER") {
    const owners = await db.user.count({ where: { clinicId: ctx.clinicId, role: "OWNER", active: true } });
    if (owners <= 1) throw new BusinessError("Tiene que quedar al menos una persona de dirección activa");
  }
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { role: parsed.data } }),
    db.session.deleteMany({ where: { userId } }), // los permisos nuevos se aplican al volver a entrar
  ]);
  await audit(ctx, "user.role", "User", userId, { from: u.role, to: parsed.data });
  // Acceso de médico nuevo (p. ej. un médico ya comprobado que vuelve a su rol): queda registrado y avisado.
  if (!wasPhysician && willBePhysician) await audit(ctx, "user.physician_granted", "User", userId, { via: "role" });
}

/**
 * Accesos de médico concedidos en los últimos 30 días (revisión PR 28, G1c). Se avisa en la página de inicio a
 * dirección y a los médicos: si alguien recibe acceso a las historias sin que nadie lo sepa, se ve.
 */
export async function recentPhysicianGrants(ctx: Ctx) {
  if (ctx.role !== "OWNER" && !isPhysician(ctx)) return [];
  const rows = await db.auditLog.findMany({
    where: { clinicId: ctx.clinicId, action: { in: ["user.physician_granted", "user.physician_suspended"] }, createdAt: { gte: new Date(Date.now() - 30 * 86400_000) } },
    orderBy: { createdAt: "desc" }, take: 10, select: { entityId: true, createdAt: true, action: true },
  });
  const users = await db.user.findMany({ where: { id: { in: rows.map((r) => r.entityId!).filter(Boolean) }, clinicId: ctx.clinicId }, select: { id: true, name: true } });
  const name = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({ name: name.get(r.entityId ?? "") ?? "—", at: r.createdAt, kind: r.action === "user.physician_granted" ? "granted" as const : "suspended" as const }));
}

/**
 * Revisión PR 29, T4: quien restablece las credenciales de un médico (dirección) recibe la contraseña o el código
 * de activación y podría entrar como él. Por eso restablecerlas le quita el acceso de médico hasta que soporte
 * lo vuelva a confirmar con él por un canal conocido (`npm run verificar:gln`). Queda en el registro y se avisa.
 */
const SUSPEND_PHYSICIAN = { glnVerifiedAt: null, glnVerifiedBy: null };

/**
 * Móvil perdido: borra su doble factor y sus códigos de recuperación, y exige contraseña inicial
 * NUEVA + código de activación nuevo (ambos entregados en persona y con caducidad de 72 h).
 */
export async function resetUserMfa(ctx: Ctx, userId: string, newInitialPassword: string) {
  assertCan(ctx, "settings.edit");
  const u = await clinicUser(ctx, userId);
  if (userId === ctx.userId) throw new BusinessError("Otra persona de dirección tiene que restablecer tu doble factor");
  const passwordHash = await hashPassword(newInitialPassword, [u.email, u.name]);
  const act = newActivation();
  await db.$transaction([
    db.user.update({
      where: { id: userId },
      data: {
        totpSecret: null, totpLastStep: null, passwordHash, mustChangePassword: true, passwordSetAt: new Date(),
        activationCodeHash: act.hash, activationExpiresAt: act.expiresAt,
        ...SUSPEND_PHYSICIAN,
      },
    }),
    db.recoveryCode.deleteMany({ where: { userId } }),
    db.session.deleteMany({ where: { userId } }),
  ]);
  await audit(ctx, "user.mfa_reset", "User", userId);
  if (physicianFlag(u)) await audit(ctx, "user.physician_suspended", "User", userId, { via: "mfa_reset" });
  return { activationCode: act.code };
}

/** Contraseña olvidada: contraseña inicial nueva (72 h). El doble factor se mantiene. */
export async function resetUserPassword(ctx: Ctx, userId: string, newPassword: string) {
  assertCan(ctx, "settings.edit");
  const u = await clinicUser(ctx, userId);
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(newPassword, [u.email, u.name]), mustChangePassword: true, passwordSetAt: new Date(), ...SUSPEND_PHYSICIAN } }),
    db.session.deleteMany({ where: { userId } }),
  ]);
  await audit(ctx, "user.password_reset", "User", userId);
  if (physicianFlag(u)) await audit(ctx, "user.physician_suspended", "User", userId, { via: "password_reset" });
}

/** Cambio de la propia contraseña (con límite de intentos); cierra las demás sesiones. */
export async function changeOwnPassword(ctx: Ctx, current: string, next: string, keepSessionId?: string) {
  const u = await clinicUser(ctx, ctx.userId);
  const key = throttleKey("pwchange", u.id);
  if (!(await reserveAttempt(key))) throw new BusinessError("Demasiados intentos. Prueba dentro de 15 minutos.");
  if (!(await bcrypt.compare(current, u.passwordHash))) {
    await audit(ctx, "user.password_change_failed", "User", u.id);
    throw new BusinessError("La contraseña actual no es correcta");
  }
  await clearAttempts(key);
  if (current === next) throw new BusinessError("La nueva contraseña tiene que ser distinta");
  await db.$transaction([
    db.user.update({ where: { id: u.id }, data: { passwordHash: await hashPassword(next, [u.email, u.name]), mustChangePassword: false, passwordSetAt: new Date() } }),
    db.session.deleteMany({ where: { userId: u.id, ...(keepSessionId && { id: { not: keepSessionId } }) } }),
  ]);
  await audit(ctx, "user.password_change", "User", u.id);
}

/** Médico: rol médico o dirección, con el GLN comprobado. La misma regla está en la base (is_physician). */
const physicianWhere = () => ({ role: { in: ["DOCTOR" as const, "OWNER" as const] }, gln: { not: null }, glnVerifiedAt: { gt: new Date(Date.now() - GLN_VERIFICATION_VALID_MS) } });

/** Médicos activos de la clínica (para elegir quién informó a la paciente o quién supervisa una inyección). */
export async function listActiveDoctors(ctx: Ctx) {
  return db.user.findMany({ where: { clinicId: ctx.clinicId, active: true, ...physicianWhere() }, select: { id: true, name: true }, orderBy: { name: "asc" } });
}

/** Comprueba que `userId` es un médico activo de esta clínica (la base de datos lo vuelve a comprobar). */
export async function assertActiveDoctor(ctx: Ctx, userId: string | null | undefined, what: string) {
  const ok = userId ? await db.user.count({ where: { id: userId, clinicId: ctx.clinicId, active: true, ...physicianWhere() } }) : 0;
  if (!ok) throw new BusinessError(`Falta ${what}`);
}

/**
 * Contexto de la persona que pidió un trabajo en segundo plano, leído EN EL MOMENTO de ejecutarlo:
 * si mientras tanto se la desactivó o se le cambió el rol, el trabajo se hace con lo que tenga ahora
 * (o no se hace). Null si ya no está activa o no es de esa clínica.
 */
export async function ctxForBackgroundUser(userId: string, clinicId: string): Promise<Ctx | null> {
  const u = await db.user.findFirst({ where: { id: userId, clinicId, active: true }, include: { clinic: { select: { edition: true } } } });
  if (!u) return null;
  return { userId: u.id, clinicId: u.clinicId, role: u.role, edition: u.clinic.edition, physician: physicianFlag(u), ip: null };
}
