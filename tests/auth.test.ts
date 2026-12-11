import { describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import { confirmEnrollment, login, sessionFromToken, startEnrollment, verifyMfa } from "@/lib/auth";
import { codeAt, currentStep, generateSecret } from "@/lib/totp";
import { changeOwnPassword, createUser, resetUserMfa, setUserActive, setUserRole } from "@/lib/users";
import { makeClinic } from "./helpers";

const PW = "contraseña-de-prueba-larga";

async function userWithMfa(clinicId: string, secret: string | null) {
  return db.user.create({
    data: {
      clinicId, role: "DOCTOR", name: "Dra. Test", email: `mfa-${Date.now()}-${Math.random()}@test.ch`,
      passwordHash: await bcrypt.hash(PW, 4), totpSecret: secret ? encrypt(secret) : null,
    },
  });
}

describe("doble factor", () => {
  it("la contraseña sola no da acceso: hace falta el código", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const { token, needsEnrollment } = await login(u.email, PW);
    expect(needsEnrollment).toBe(false);
    expect((await sessionFromToken(token))!.mfaVerified).toBe(false);

    await expect(verifyMfa(token, "000000")).rejects.toThrow(/incorrecto/);
    await verifyMfa(token, codeAt(secret, currentStep()));
    expect((await sessionFromToken(token))!.mfaVerified).toBe(true);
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
    for (let i = 0; i < 4; i++) await expect(verifyMfa(token, "111111")).rejects.toThrow(/incorrecto/);
    await expect(verifyMfa(token, "111111")).rejects.toThrow(/Demasiados/);
    expect(await sessionFromToken(token)).toBeNull();
    const again = (await login(u.email, PW)).token;
    await expect(verifyMfa(again, codeAt(secret, currentStep()))).rejects.toThrow(/bloqueada/);
  });

  it("primera vez: configura la app y queda activado", async () => {
    const c = await makeClinic();
    const u = await userWithMfa(c.clinic.id, null);
    const { token, needsEnrollment } = await login(u.email, PW);
    expect(needsEnrollment).toBe(true);
    const { secret, uri } = await startEnrollment(token);
    expect(uri).toContain(`secret=${secret}`);
    expect((await startEnrollment(token)).secret).toBe(secret); // recargar la página no cambia el QR
    await expect(confirmEnrollment(token, "123456")).rejects.toThrow(/incorrecto/);
    await confirmEnrollment(token, codeAt(secret, currentStep()));
    const saved = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(saved.totpSecret).toMatch(/^v1:/); // guardado cifrado
    expect((await sessionFromToken(token))!.mfaVerified).toBe(true);
  });

  it("un usuario dado de baja no puede entrar y pierde sus sesiones", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const { token } = await login(u.email, PW);
    await verifyMfa(token, codeAt(secret, currentStep()));
    await setUserActive(c.ctx.OWNER, u.id, false);
    expect(await sessionFromToken(token)).toBeNull();
    await expect(login(u.email, PW)).rejects.toThrow(/incorrectos/);
  });
});

describe("gestión de usuarios", () => {
  it("solo dirección gestiona usuarios; el nuevo debe cambiar la contraseña", async () => {
    const c = await makeClinic();
    await expect(createUser(c.ctx.DOCTOR, { name: "X Y", email: "x@y.ch", role: "NURSE", initialPassword: "inicial-larga-123" })).rejects.toThrow(/Sin permiso/);
    const email = `nueva-${Date.now()}@test.ch`;
    const u = await createUser(c.ctx.OWNER, { name: "Nueva Enfermera", email, role: "NURSE", initialPassword: "inicial-larga-123" });
    expect(u.mustChangePassword).toBe(true);
    await expect(createUser(c.ctx.OWNER, { name: "Otra", email, role: "NURSE", initialPassword: "inicial-larga-123" })).rejects.toThrow(/Ya existe/);
    await expect(createUser(c.ctx.OWNER, { name: "Corta", email: `c-${email}`, role: "NURSE", initialPassword: "corta" })).rejects.toThrow();

    const ctx = { userId: u.id, clinicId: c.clinic.id, role: u.role };
    await expect(changeOwnPassword(ctx, "mal", "nueva-contraseña-larga")).rejects.toThrow(/actual no es correcta/);
    await changeOwnPassword(ctx, "inicial-larga-123", "nueva-contraseña-larga");
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).mustChangePassword).toBe(false);
  });

  it("no se puede dejar la clínica sin dirección ni tocarse a uno mismo", async () => {
    const c = await makeClinic();
    await expect(setUserActive(c.ctx.OWNER, c.users.OWNER.id, false)).rejects.toThrow(/ti misma/);
    await expect(setUserRole(c.ctx.OWNER, c.users.OWNER.id, "NURSE")).rejects.toThrow(/propio rol/);
    const other = await makeClinic();
    await expect(resetUserMfa(c.ctx.OWNER, other.users.DOCTOR.id)).rejects.toThrow(/no encontrado/);
  });

  it("cambiar el rol cierra las sesiones para aplicar los permisos nuevos", async () => {
    const c = await makeClinic();
    const secret = generateSecret();
    const u = await userWithMfa(c.clinic.id, secret);
    const { token } = await login(u.email, PW);
    await verifyMfa(token, codeAt(secret, currentStep()));
    await setUserRole(c.ctx.OWNER, u.id, "RECEPTION");
    expect(await sessionFromToken(token)).toBeNull();
  });
});
