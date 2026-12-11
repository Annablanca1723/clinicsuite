// Gestión de usuarios de la clínica (solo dirección) y de la propia cuenta.
import bcrypt from "bcryptjs";
import { z } from "zod";
import type { Role } from "@prisma/client";
import { db } from "./db";
import { audit } from "./audit";
import { assertCan } from "./rbac";
import { BusinessError, NotFoundError } from "./errors";
import { hashPassword } from "./auth";
import type { Ctx } from "./context";

export async function listUsers(ctx: Ctx) {
  assertCan(ctx.role, "settings.edit");
  return db.user.findMany({
    where: { clinicId: ctx.clinicId },
    select: { id: true, name: true, email: true, role: true, gln: true, active: true, totpSecret: true, createdAt: true },
    orderBy: [{ active: "desc" }, { name: "asc" }],
  }).then((rows) => rows.map(({ totpSecret, ...u }) => ({ ...u, mfaConfigured: !!totpSecret })));
}

export const newUserInput = z.object({
  name: z.string().trim().min(2),
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(["OWNER", "DOCTOR", "NURSE", "THERAPIST", "RECEPTION"]),
  gln: z.string().trim().regex(/^\d{13}$/, "El GLN tiene 13 dígitos").optional().nullable().or(z.literal("").transform(() => null)),
  initialPassword: z.string().min(12),
});

/** Alta de usuario con contraseña inicial: tendrá que cambiarla y configurar el doble factor al entrar. */
export async function createUser(ctx: Ctx, input: z.input<typeof newUserInput>) {
  assertCan(ctx.role, "settings.edit");
  const d = newUserInput.parse(input);
  if (await db.user.findUnique({ where: { email: d.email } })) throw new BusinessError("Ya existe un usuario con ese email");
  const u = await db.user.create({
    data: {
      clinicId: ctx.clinicId, name: d.name, email: d.email, role: d.role as Role, gln: d.gln ?? null,
      passwordHash: await hashPassword(d.initialPassword), mustChangePassword: true,
    },
  });
  await audit(ctx, "user.create", "User", u.id, { role: d.role });
  return u;
}

async function clinicUser(ctx: Ctx, userId: string) {
  const u = await db.user.findFirst({ where: { id: userId, clinicId: ctx.clinicId } });
  if (!u) throw new NotFoundError("Usuario");
  return u;
}

/** Dar de baja no borra (el historial y la auditoría siguen apuntando a la persona): desactiva y cierra sus sesiones. */
export async function setUserActive(ctx: Ctx, userId: string, active: boolean) {
  assertCan(ctx.role, "settings.edit");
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

export async function setUserRole(ctx: Ctx, userId: string, role: Role) {
  assertCan(ctx.role, "settings.edit");
  if (userId === ctx.userId) throw new BusinessError("No puedes cambiar tu propio rol");
  const u = await clinicUser(ctx, userId);
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { role } }),
    db.session.deleteMany({ where: { userId } }), // los permisos nuevos se aplican al volver a entrar
  ]);
  await audit(ctx, "user.role", "User", userId, { from: u.role, to: role });
}

/** Si alguien pierde el móvil: borra su doble factor y lo tendrá que configurar de nuevo. */
export async function resetUserMfa(ctx: Ctx, userId: string) {
  assertCan(ctx.role, "settings.edit");
  await clinicUser(ctx, userId);
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { totpSecret: null, totpLastStep: null } }),
    db.session.deleteMany({ where: { userId } }),
  ]);
  await audit(ctx, "user.mfa_reset", "User", userId);
}

export async function resetUserPassword(ctx: Ctx, userId: string, newPassword: string) {
  assertCan(ctx.role, "settings.edit");
  await clinicUser(ctx, userId);
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(newPassword), mustChangePassword: true } }),
    db.session.deleteMany({ where: { userId } }),
  ]);
  await audit(ctx, "user.password_reset", "User", userId);
}

/** Cambio de la propia contraseña; cierra las demás sesiones abiertas. */
export async function changeOwnPassword(ctx: Ctx, current: string, next: string, keepSessionId?: string) {
  const u = await clinicUser(ctx, ctx.userId);
  if (!(await bcrypt.compare(current, u.passwordHash))) throw new BusinessError("La contraseña actual no es correcta");
  if (current === next) throw new BusinessError("La nueva contraseña tiene que ser distinta");
  await db.$transaction([
    db.user.update({ where: { id: u.id }, data: { passwordHash: await hashPassword(next), mustChangePassword: false } }),
    db.session.deleteMany({ where: { userId: u.id, ...(keepSessionId && { id: { not: keepSessionId } }) } }),
  ]);
  await audit(ctx, "user.password_change", "User", u.id);
}
