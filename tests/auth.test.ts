import { describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import {
  confirmEnrollment, IDLE_MINUTES, INITIAL_CREDENTIAL_HOURS, login, newActivation, regenerateRecoveryCodes,
  remainingRecoveryCodes, sessionFromToken, startEnrollment, clearPendingRecoveryCodes, pendingRecoveryCodes, verifyMfa,
} from "@/lib/auth";
import { codeAt, currentStep, generateSecret } from "@/lib/totp";
import { changeOwnPassword, createUser, resetUserMfa, setUserActive, setUserRole } from "@/lib/users";
import { bootstrapOwner, reissueAccess } from "@/lib/bootstrap";
import { purgeExpiredThrottles, reserveAttempt } from "@/lib/throttle";
import { makeClinic } from "./helpers";

const PW = "contraseña-de-prueba-larga";
const INITIAL = "inicial-larga-7391";

async function userWithMfa(clinicId: string, secret: string | null, extra: object = {}) {
  return db.user.create({
    data: {
      clinicId, role: "DOCTOR", gln: "7601000000002", name: "Dra. Test", email: `mfa-${Date.now()}-${Math.random()}@test.ch`,
      passwordHash: await bcrypt.hash(PW, 4), totpSecret: secret ? encrypt(secret) : null, ...extra,
    },
  });
}

async function fullLogin(email: string, secret: string, password = PW) {
  const { token } = await login(email, password);
  return verifyMfa(token, codeAt(secret, currentStep()));
}

/** Usuario sin móvil registrado, con código de activación como lo entrega dirección. */
async function userToEnroll(clinicId: string) {
  const act = newActivation();
  const u = await userWithMfa(clinicId, null, { activationCodeHash: act.hash, activationExpiresAt: act.expiresAt });
  return { u, activationCode: act.code };
}

describe("doble factor", () => {
  it("la contraseña sola no da acceso: hace falta el código, y el token cambia al entrar", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const { token, needsEnrollment } = await login(u.email, PW);
    expect(needsEnrollment).toBe(false);
    expect((await sessionFromToken(token))!.mfaVerified).toBe(false);

    await expect(verifyMfa(token, "000000")).rejects.toThrow(/incorrecto/);
    const full = await verifyMfa(token, codeAt(secret, currentStep()));
    expect(full).not.toBe(token);
    expect(await sessionFromToken(token)).toBeNull(); // el token pendiente ya no vale
    expect((await sessionFromToken(full))!.mfaVerified).toBe(true);
  });

  it("un código ya usado no sirve otra vez (repetición)", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const code = codeAt(secret, currentStep());
    await verifyMfa((await login(u.email, PW)).token, code);
    const second = (await login(u.email, PW)).token;
    await expect(verifyMfa(second, code)).rejects.toThrow(/incorrecto/);
  });

  it("bloquea tras 5 códigos incorrectos y cierra la sesión pendiente", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const { token } = await login(u.email, PW);
    for (let i = 0; i < 5; i++) await expect(verifyMfa(token, "111111")).rejects.toThrow(/incorrecto/);
    const again = (await login(u.email, PW)).token;
    await expect(verifyMfa(again, codeAt(secret, currentStep()))).rejects.toThrow(/Demasiados/);
    expect(await sessionFromToken(again)).toBeNull();
  });

  it("60 códigos en paralelo: como mucho 5 se evalúan (revisión A1)", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const { token } = await login(u.email, PW);
    const good = codeAt(secret, currentStep());
    const tries = Array.from({ length: 60 }, (_, i) => String(100000 + i)).filter((x) => x !== good);
    await Promise.allSettled(tries.map((code) => verifyMfa(token, code)));
    const evaluated = await db.auditLog.count({ where: { entityId: u.id, action: "auth.mfa_failed" } });
    expect(evaluated).toBeLessThanOrEqual(5);
  }, 60_000);

  it("40 contraseñas en paralelo: como mucho 5 se evalúan (revisión A1)", async () => {
    const c = await makeClinic();
    const u = await userWithMfa(c.clinic.id, generateSecret());
    await Promise.allSettled(Array.from({ length: 40 }, (_, i) => login(u.email, `mal-${i}`)));
    const evaluated = await db.auditLog.count({ where: { entityId: u.id, action: "auth.login_failed" } });
    expect(evaluated).toBeLessThanOrEqual(5);
    // Bloqueada: ni siquiera la contraseña correcta entra durante la ventana.
    await expect(login(u.email, PW)).rejects.toThrow(/incorrectos/);
  }, 60_000);

  it("el mensaje no revela si la cuenta existe o está bloqueada (revisión M2)", async () => {
    const c = await makeClinic();
    const u = await userWithMfa(c.clinic.id, generateSecret());
    const msg = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);
    const missing = await msg(login(`nadie-${Date.now()}@nada.ch`, "x-incorrecta"));
    const wrong = await msg(login(u.email, "x-incorrecta"));
    for (let i = 0; i < 5; i++) await login(u.email, "mal").catch(() => {});
    const locked = await msg(login(u.email, PW));
    expect(wrong).toBe(missing);
    expect(locked).toBe(missing);
  });

  it("primera vez: hace falta el código de activación de dirección, y da códigos de recuperación", async () => {
    const c = await makeClinic();
    const { u, activationCode } = await userToEnroll(c.clinic.id);
    const { token, needsEnrollment } = await login(u.email, PW);
    expect(needsEnrollment).toBe(true);
    const { secret, uri } = await startEnrollment(token);
    expect(uri).toContain(`secret=${secret}`);
    expect((await startEnrollment(token)).secret).toBe(secret); // recargar la página no cambia el QR
    const code = codeAt(secret, currentStep());
    await expect(confirmEnrollment(token, "AAAA-BBBB-CCCC", code)).rejects.toThrow(/activación/);
    await expect(confirmEnrollment(token, activationCode, "123456")).rejects.toThrow(/incorrecto/);
    const full = await confirmEnrollment(token, activationCode.toLowerCase(), code);
    const saved = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(saved.totpSecret).toMatch(/^v1:/); // guardado cifrado
    expect(saved.activationCodeHash).toBeNull(); // un solo uso
    const s = (await sessionFromToken(full))!;
    expect(s.mfaVerified).toBe(true);
    const codes = (await pendingRecoveryCodes(s.id))!;
    expect(codes).toHaveLength(10);
    expect(await pendingRecoveryCodes(s.id)).toEqual(codes); // recargar no los pierde
    await clearPendingRecoveryCodes(s.id);
    expect(await pendingRecoveryCodes(s.id)).toBeNull(); // confirmados: no se vuelven a ver
  });

  it("un código de activación caducado no sirve", async () => {
    const c = await makeClinic();
    const act = newActivation();
    const u = await userWithMfa(c.clinic.id, null, { activationCodeHash: act.hash, activationExpiresAt: new Date(Date.now() - 1000) });
    const { token } = await login(u.email, PW);
    const { secret } = await startEnrollment(token);
    await expect(confirmEnrollment(token, act.code, codeAt(secret, currentStep()))).rejects.toThrow(/caducado/);
  });

  it("tras restablecer el doble factor, la contraseña sola no registra un móvil (revisión M1)", async () => {
    const c = await makeClinic();
    const u = await userWithMfa(c.clinic.id, generateSecret());
    const { activationCode } = await resetUserMfa(c.ctx.OWNER, u.id, INITIAL);
    // Quien conozca la contraseña antigua ya no entra.
    await expect(login(u.email, PW)).rejects.toThrow(/incorrectos/);
    // Con la contraseña inicial nueva pero sin el código de activación tampoco.
    const { token, needsEnrollment } = await login(u.email, INITIAL);
    expect(needsEnrollment).toBe(true);
    const { secret } = await startEnrollment(token);
    await expect(confirmEnrollment(token, "", codeAt(secret, currentStep()))).rejects.toThrow(/activación/);
    expect((await sessionFromToken(token))!.mfaVerified).toBe(false);
    // Con el código entregado en persona, sí.
    await confirmEnrollment(token, activationCode, codeAt(secret, currentStep()));
  });

  it("códigos de recuperación: entran una vez cada uno y se pueden renovar (revisión M4)", async () => {
    const c = await makeClinic();
    const { u, activationCode } = await userToEnroll(c.clinic.id);
    const t0 = (await login(u.email, PW)).token;
    const { secret } = await startEnrollment(t0);
    const full = await confirmEnrollment(t0, activationCode, codeAt(secret, currentStep()));
    const sid = (await sessionFromToken(full))!.id;
    const [first, second] = (await pendingRecoveryCodes(sid))!;

    const t1 = (await login(u.email, PW)).token;
    expect((await sessionFromToken(await verifyMfa(t1, first)))!.mfaVerified).toBe(true);
    const t2 = (await login(u.email, PW)).token;
    await expect(verifyMfa(t2, first)).rejects.toThrow(/incorrecto/); // ya usado
    expect(await remainingRecoveryCodes(u.id)).toBe(9);

    const uctx = { userId: u.id, clinicId: c.clinic.id, role: u.role, edition: c.clinic.edition };
    // Sin la contraseña no se generan códigos nuevos (sesión desatendida).
    await expect(regenerateRecoveryCodes(uctx, sid, "no-es-la-mia")).rejects.toThrow(/no es correcta/);
    expect(await remainingRecoveryCodes(u.id)).toBe(9);
    await regenerateRecoveryCodes(uctx, sid, PW);
    expect(await remainingRecoveryCodes(u.id)).toBe(10);
    const t3 = (await login(u.email, PW)).token;
    await expect(verifyMfa(t3, second)).rejects.toThrow(/incorrecto/); // los antiguos quedan anulados
  });

  it("la sesión se cierra tras 30 minutos sin actividad (revisión M3)", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const full = await fullLogin(u.email, secret);
    const s = (await sessionFromToken(full))!;
    await db.session.update({ where: { id: s.id }, data: { lastSeenAt: new Date(Date.now() - (IDLE_MINUTES + 1) * 60_000) } });
    expect(await sessionFromToken(full)).toBeNull();
  });

  it("la contraseña inicial caduca a las 72 horas", async () => {
    const c = await makeClinic();
    const u = await userWithMfa(c.clinic.id, generateSecret(), {
      mustChangePassword: true, passwordSetAt: new Date(Date.now() - (INITIAL_CREDENTIAL_HOURS + 1) * 3600_000),
    });
    await expect(login(u.email, PW)).rejects.toThrow(/caducado/);
  });

  it("un usuario dado de baja no puede entrar y pierde sus sesiones", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const full = await fullLogin(u.email, secret);
    await setUserActive(c.ctx.OWNER, u.id, false);
    expect(await sessionFromToken(full)).toBeNull();
    await expect(login(u.email, PW)).rejects.toThrow(/incorrectos/);
  });
});

describe("gestión de usuarios", () => {
  it("solo dirección gestiona usuarios; el nuevo recibe código de activación y debe cambiar la contraseña", async () => {
    const c = await makeClinic();
    await expect(createUser(c.ctx.DOCTOR, { name: "X Y", email: "x@y.ch", role: "NURSE", initialPassword: INITIAL })).rejects.toThrow(/Sin permiso/);
    const email = `nueva-${Date.now()}@test.ch`;
    const { user: u, activationCode } = await createUser(c.ctx.OWNER, { name: "Nueva Enfermera", email, role: "NURSE", initialPassword: INITIAL });
    expect(activationCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(u.mustChangePassword).toBe(true);
    expect(u.activationCodeHash).not.toContain(activationCode.replace(/-/g, ""));
    await expect(createUser(c.ctx.OWNER, { name: "Otra", email, role: "NURSE", initialPassword: INITIAL })).rejects.toThrow(/no se puede usar/);
    await expect(createUser(c.ctx.OWNER, { name: "Corta", email: `c-${email}`, role: "NURSE", initialPassword: "corta" })).rejects.toThrow();
    await expect(createUser(c.ctx.OWNER, { name: "Común", email: `d-${email}`, role: "NURSE", initialPassword: "contraseña123" })).rejects.toThrow();
    await expect(createUser(c.ctx.OWNER, { name: "Rol", email: `e-${email}`, role: "ADMIN" as never, initialPassword: INITIAL })).rejects.toThrow();

    const ctx = { userId: u.id, clinicId: c.clinic.id, role: u.role, edition: c.clinic.edition };
    await expect(changeOwnPassword(ctx, "mal", "nueva-contraseña-larga")).rejects.toThrow(/actual no es correcta/);
    await changeOwnPassword(ctx, INITIAL, "nueva-contraseña-larga");
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).mustChangePassword).toBe(false);
  });

  it("cambiar la propia contraseña también tiene límite de intentos", async () => {
    const c = await makeClinic();
    const ctx = c.ctx.DOCTOR;
    await Promise.allSettled(Array.from({ length: 10 }, () => changeOwnPassword(ctx, "mal", "nueva-contraseña-larga")));
    await expect(changeOwnPassword(ctx, "mal", "nueva-contraseña-larga")).rejects.toThrow(/Demasiados/);
  });

  it("no se puede dejar la clínica sin dirección ni tocarse a uno mismo", async () => {
    const c = await makeClinic();
    await expect(setUserActive(c.ctx.OWNER, c.users.OWNER.id, false)).rejects.toThrow(/ti misma/);
    await expect(setUserRole(c.ctx.OWNER, c.users.OWNER.id, "NURSE")).rejects.toThrow(/propio rol/);
    await expect(setUserRole(c.ctx.OWNER, c.users.DOCTOR.id, "SUPERADMIN")).rejects.toThrow(/no válido/);
    await expect(resetUserMfa(c.ctx.OWNER, c.users.OWNER.id, INITIAL)).rejects.toThrow(/Otra persona/);
    const other = await makeClinic();
    await expect(resetUserMfa(c.ctx.OWNER, other.users.DOCTOR.id, INITIAL)).rejects.toThrow(/no encontrado/);
  });

  it("cambiar el rol cierra las sesiones para aplicar los permisos nuevos", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const full = await fullLogin(u.email, secret);
    await setUserRole(c.ctx.OWNER, u.id, "RECEPTION");
    expect(await sessionFromToken(full)).toBeNull();
  });
});

describe("alta de la primera persona de dirección (script de operaciones)", () => {
  it("crea clínica y dirección con contraseña inicial y código de activación, y lo registra", async () => {
    const email = `owner-${Date.now()}@test.ch`;
    await expect(bootstrapOwner({ clinicName: "Clínica X", canton: "ZH", name: "Dra. Primera", email, operator: "", edition: "medica" })).rejects.toThrow();
    const r = await bootstrapOwner({ clinicName: "Clínica X", canton: "zh", name: "Dra. Primera", email, operator: "Operador Test", edition: "medica" });
    const log = await db.auditLog.findFirstOrThrow({ where: { entityId: r.userId, action: "ops.owner_bootstrap" } });
    expect(log.detail).toEqual({ operator: "Operador Test", edition: "MEDICAL", physician: false });

    const { token, needsEnrollment } = await login(email, r.initialPassword);
    expect(needsEnrollment).toBe(true);
    const { secret } = await startEnrollment(token);
    const full = await confirmEnrollment(token, r.activationCode, codeAt(secret, currentStep()));
    const s = (await sessionFromToken(full))!;
    expect(s.user.role).toBe("OWNER");
    expect(s.user.mustChangePassword).toBe(true);
    await expect(bootstrapOwner({ clinicName: "Otra", canton: "ZH", name: "Dra. Primera", email, operator: "Operador Test", edition: "medica" })).rejects.toThrow(/ya tiene cuenta/);
  });

  it("reemitir acceso solo si no hay otra dirección que pueda hacerlo desde la aplicación", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret, { role: "OWNER" });
    await expect(reissueAccess(u.email, "Operador Test")).rejects.toThrow(/otra persona de dirección/);
    // Nunca para cuentas que no son de dirección, haya o no dirección activa.
    await expect(reissueAccess((await db.user.findUniqueOrThrow({ where: { id: c.users.NURSE.id } })).email, "Operador Test")).rejects.toThrow(/Solo se reemite/);
    await db.user.update({ where: { id: c.users.OWNER.id }, data: { active: false } });
    const full = await fullLogin(u.email, secret);
    await expect(reissueAccess((await db.user.findUniqueOrThrow({ where: { id: c.users.NURSE.id } })).email, "Operador Test")).rejects.toThrow(/Solo se reemite/);
    const r = await reissueAccess(u.email, "Operador Test");
    expect(await sessionFromToken(full)).toBeNull();
    await expect(login(u.email, PW)).rejects.toThrow(/incorrectos/);
    expect((await login(u.email, r.initialPassword)).needsEnrollment).toBe(true);
    expect(await db.auditLog.count({ where: { entityId: u.id, action: "ops.access_reissued" } })).toBe(1);
  });
});

describe("limpieza de intentos", () => {
  it("borra las ventanas caducadas y conserva las vigentes", async () => {
    const old = `prueba-vieja-${Date.now()}`;
    const fresh = `prueba-nueva-${Date.now()}`;
    await reserveAttempt(old);
    await reserveAttempt(fresh);
    await db.authThrottle.update({ where: { key: old }, data: { windowStart: new Date(Date.now() - 16 * 60_000) } });
    await purgeExpiredThrottles();
    expect(await db.authThrottle.findUnique({ where: { key: old } })).toBeNull();
    expect(await db.authThrottle.findUnique({ where: { key: fresh } })).not.toBeNull();
  });
});
