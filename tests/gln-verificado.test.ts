// Secreto médico (revisión PR 28, G1-G4): un GLN con el dígito de control bien calculado se puede inventar,
// y el GLN de dirección abre la historia clínica. Ahora solo da acceso de médico un GLN comprobado en MedReg
// por operaciones; queda en el registro y se avisa en la clínica; la base lo garantiza también.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { can } from "@/lib/rbac";
import { createUser, recentPhysicianGrants, setUserRole } from "@/lib/users";
import { bootstrapOwner, verifyPhysicianGln } from "@/lib/bootstrap";
import { encrypt } from "@/lib/crypto";
import { validateTardoc } from "@/modules/billing/tardoc";
import { makeClinic } from "./helpers";

const PW = "Una-contraseña-larga-2026!";
const mail = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}@x.ch`;

describe("G1: desde la aplicación un GLN no abre la historia", () => {
  it("dirección no puede dar un GLN a otra cuenta de dirección (ni a enfermería): solo a un médico", async () => {
    const c = await makeClinic();
    for (const role of ["OWNER", "NURSE", "RECEPTION"] as const) {
      await expect(createUser(c.ctx.OWNER, { name: "Otra", email: mail("o"), role, gln: "7601000000026", initialPassword: PW })).rejects.toThrow(/solo se pone a un médico/);
    }
  });

  it("médico nuevo con un GLN inventado pero válido: la cuenta existe, pero no ve datos de salud hasta comprobarlo", async () => {
    const c = await makeClinic();
    const { user } = await createUser(c.ctx.OWNER, { name: "Dr. Inventado", email: mail("d"), role: "DOCTOR", gln: "7601000000026", initialPassword: PW });
    expect(user.glnVerifiedAt).toBeNull();
    const ctx = { userId: user.id, clinicId: c.clinic.id, role: "DOCTOR" as const, edition: "MEDICAL" as const, physician: false };
    expect(can(ctx, "clinical.view")).toBe(false);
    expect(can(ctx, "injection.create")).toBe(false);
    expect(can(ctx, "agenda.view")).toBe(true);
    // Ni en la base: no cuenta como médico (no informa, no supervisa).
    expect((await db.$queryRaw<{ ok: boolean }[]>`SELECT public.is_physician(${user.id}) AS ok`)[0].ok).toBe(false);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "user.create", entityId: user.id } })).detail).toMatchObject({ glnPendingVerification: true });
  });

  it("operaciones lo comprueba en MedReg: acceso de médico, registro y aviso en la clínica", async () => {
    const c = await makeClinic();
    const { user } = await createUser(c.ctx.OWNER, { name: "Dra. Real", email: mail("r"), role: "DOCTOR", gln: "7601000000026", initialPassword: PW });
    await expect(verifyPhysicianGln({ email: user.email, operator: "Operador Test", medreg: "corto" })).rejects.toThrow();
    await verifyPhysicianGln({ email: user.email, operator: "Operador Test", medreg: "MedReg 13/12/2026: Dra. Real, Médica, GLN coincide" });
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(u.glnVerifiedAt).not.toBeNull();
    expect(u.glnVerifiedBy).toMatch(/Operador Test: MedReg/);
    expect((await db.$queryRaw<{ ok: boolean }[]>`SELECT public.is_physician(${user.id}) AS ok`)[0].ok).toBe(true);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "user.physician_granted", entityId: user.id } });
    expect(log.detail).toMatchObject({ via: "ops.verify_gln", operator: "Operador Test" });
    // Aviso: dirección y médicos lo ven; recepción, no.
    expect((await recentPhysicianGrants(c.ctx.OWNER)).map((g) => g.name)).toContain("Dra. Real");
    expect((await recentPhysicianGrants(c.ctx.DOCTOR)).map((g) => g.name)).toContain("Dra. Real");
    expect(await recentPhysicianGrants(c.ctx.RECEPTION)).toEqual([]);
    // Enfermería o recepción nunca son «médico», aunque operaciones lo intente.
    await expect(verifyPhysicianGln({ email: (await db.user.findUniqueOrThrow({ where: { id: c.users.NURSE.id } })).email, operator: "Operador Test", medreg: "MedReg 13/12/2026: no aplica", gln: "7601000000033" }))
      .rejects.toThrow(/Solo se comprueba el GLN de un médico/);
  });

  it("médico-director por el script de alta: hace falta la nota de MedReg; queda comprobado y registrado", async () => {
    const base = { clinicName: `Clínica ${Date.now()}`, canton: "ZH", edition: "medica" as const, name: "Dra. Directora", operator: "Operador Test", gln: "7601000000026" };
    await expect(bootstrapOwner({ ...base, email: mail("b") })).rejects.toThrow(/MedReg/);
    const r = await bootstrapOwner({ ...base, email: mail("b"), medreg: "MedReg 13/12/2026: Dra. Directora, Médica, GLN coincide" });
    expect((await db.user.findUniqueOrThrow({ where: { id: r.userId } })).glnVerifiedAt).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: "user.physician_granted", entityId: r.userId } })).toBe(1);
  });

  it("cambiar el GLN anula la comprobación (también escribiendo en la base)", async () => {
    const c = await makeClinic();
    await db.user.update({ where: { id: c.users.DOCTOR.id }, data: { gln: "7601000000026" } });
    expect((await db.user.findUniqueOrThrow({ where: { id: c.users.DOCTOR.id } })).glnVerifiedAt).toBeNull();
  });

  it("volver a ser médico (un médico comprobado que estuvo en otro rol) también queda registrado y avisado", async () => {
    const c = await makeClinic();
    await setUserRole(c.ctx.OWNER, c.users.DOCTOR.id, "RECEPTION");
    await setUserRole(c.ctx.OWNER, c.users.DOCTOR.id, "DOCTOR");
    expect(await db.auditLog.count({ where: { action: "user.physician_granted", entityId: c.users.DOCTOR.id } })).toBe(1);
  });
});

describe("G2: la base lo garantiza", () => {
  it("médico sin GLN, GLN con el dígito mal o no suizo, o comprobado sin GLN: rechazados", async () => {
    const c = await makeClinic();
    const row = (data: object) => db.user.create({ data: { clinicId: c.clinic.id, name: "X", email: mail("g"), passwordHash: "x", role: "NURSE", ...data } });
    await expect(row({ role: "DOCTOR" })).rejects.toThrow(/User_doctor_has_gln/);
    await expect(row({ role: "DOCTOR", gln: "7601000000000" })).rejects.toThrow(/User_gln_valid/);
    await expect(row({ gln: "4012345000009" })).rejects.toThrow(/User_gln_valid/); // válido GS1, pero no suizo
    await expect(row({ glnVerifiedAt: new Date() })).rejects.toThrow(/User_gln_verified_needs_gln/);
  });
});

describe("G3 y G4: datos antiguos", () => {
  it("TARDOC no sale con un AVS o un GLN que no cumplen", () => {
    const invoice = { lines: [{ description: "Consulta", tardocCode: "AA.00.0010", vatRateBp: 0 }] } as never;
    const patient = (ahv: string) => ({ basicInsurance: true, insurer: "CSS", ahvNumber: encrypt(ahv) }) as never;
    expect(validateTardoc({ invoice, patient: patient("756.1234.5678.98"), provider: { name: "Dr", gln: "7601000000002" } })).toContain("El nº AVS de la ficha no es válido: corrígelo en la ficha");
    expect(validateTardoc({ invoice, patient: patient("756.1234.5678.97"), provider: { name: "Dr", gln: "7601000000000" } })).toContain("El GLN del profesional no es válido");
    expect(validateTardoc({ invoice, patient: patient("756.1234.5678.97"), provider: { name: "Dr", gln: "7601000000002" } })).toEqual([]);
  });
});
