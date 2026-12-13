// Ronda de 117 pruebas, 2ª tanda de datos imposibles: 12 (médico sin GLN), 27 (AVS con dígito de control
// erróneo), 42 (dosis «1e9» → «Error inesperado»), 68 (línea de 0 CHF) y 83 (producto repetido).
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { gs1CheckDigitOk, isValidGln, normalizeAhv } from "@/lib/gs1";
import { createUser, setUserRole } from "@/lib/users";
import { updatePatient } from "@/modules/patients";
import { addLine, createInvoice } from "@/modules/billing";
import { createProduct } from "@/modules/inventory";
import { recordInjection } from "@/modules/clinical";
import { makeClinic, signTreatmentConsent } from "./helpers";

describe("dígito de control GS1 (GLN y AVS)", () => {
  it("ejemplos oficiales y una cifra cambiada", () => {
    expect(normalizeAhv("756.1234.5678.97")).toBe("756.1234.5678.97");
    expect(normalizeAhv("7561234567897")).toBe("756.1234.5678.97");
    expect(normalizeAhv("756 1234 5678 97")).toBe("756.1234.5678.97");
    expect(normalizeAhv("756.1234.5678.98")).toBeNull();
    expect(normalizeAhv("757.1234.5678.97")).toBeNull();
    expect(normalizeAhv("756.1234.5678")).toBeNull();
    expect(isValidGln("7601000000002")).toBe(true);
    expect(isValidGln("7601000000000")).toBe(false);
    expect(gs1CheckDigitOk("abc")).toBe(false);
  });
});

describe("usuarios (12)", () => {
  it("médico sin GLN o con GLN erróneo: no se da de alta; tampoco se cambia a médico a quien no lo tiene", async () => {
    const c = await makeClinic();
    const base = { name: "Dra. Nueva", role: "DOCTOR", initialPassword: "Una-contraseña-larga-2026!" } as const;
    await expect(createUser(c.ctx.OWNER, { ...base, email: `a${Date.now()}@x.ch` })).rejects.toThrow(/necesita su GLN/);
    await expect(createUser(c.ctx.OWNER, { ...base, email: `b${Date.now()}@x.ch`, gln: "7601000000000" })).rejects.toThrow(/GLN no es válido/);
    const ok = await createUser(c.ctx.OWNER, { ...base, email: `c${Date.now()}@x.ch`, gln: "7601000000026" });
    expect(ok.user.gln).toBe("7601000000026");
    await expect(setUserRole(c.ctx.OWNER, c.users.NURSE.id, "DOCTOR")).rejects.toThrow(/necesita su GLN/);
  });
});

describe("pacientes (27)", () => {
  it("AVS con la última cifra mal: no se guarda; bien escrito (con o sin puntos), se guarda con el formato oficial", async () => {
    const c = await makeClinic();
    const base = { firstName: "Laura", lastName: "Meier", basicInsurance: true, insurer: "CSS", insuranceNumber: "80756" };
    await expect(updatePatient(c.ctx.RECEPTION, c.patient.id, { ...base, ahvNumber: "756.1234.5678.98" })).rejects.toThrow(/nº AVS no es válido/);
    await updatePatient(c.ctx.RECEPTION, c.patient.id, { ...base, ahvNumber: "7561234567897" });
    const { decryptOpt } = await import("@/lib/crypto");
    expect(decryptOpt((await db.patient.findUniqueOrThrow({ where: { id: c.patient.id } })).ahvNumber)).toBe("756.1234.5678.97");
  });
});

describe("clínico (42)", () => {
  it("«1e9» unidades: mensaje en español, nada guardado (no es un límite de dosis, es el tamaño del dato)", async () => {
    const c = await makeClinic();
    await signTreatmentConsent(c);
    const input = { patientId: c.patient.id, lotId: c.lot.id, zone: "Frente", warningsReviewed: true };
    await expect(recordInjection(c.ctx.DOCTOR, { ...input, quantity: 1e9 })).rejects.toThrow(/Cantidad no válida/);
    await expect(recordInjection(c.ctx.DOCTOR, { ...input, quantity: Infinity })).rejects.toThrow(/Cantidad no válida/);
    await expect(recordInjection(c.ctx.DOCTOR, { ...input, quantity: 1.234 })).rejects.toThrow(/2 decimales/);
    expect(await db.injectionRecord.count({ where: { patientId: c.patient.id } })).toBe(0);
  });
});

describe("caja (68) y stock (83)", () => {
  it("línea de 0 CHF: no", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { description: "Consulta", quantity: 1, unitPriceRappen: 0, vatRateBp: 810 })).rejects.toThrow(/Falta el precio/);
  });

  it("producto con el mismo nombre y marca (sin mirar mayúsculas ni acentos): avisa; otra marca, sí; dos a la vez, solo uno", async () => {
    const c = await makeClinic();
    const p = { name: "Sérum Vitamina C", brand: "Lumière", unit: "PIECE", isInjectable: false } as const;
    await createProduct(c.ctx.OWNER, p);
    await expect(createProduct(c.ctx.OWNER, { ...p, name: " serum vitamina c ", brand: "LUMIERE" })).rejects.toThrow(/Ya hay un producto/);
    await createProduct(c.ctx.OWNER, { ...p, brand: "Otra" });
    // Sin marca, el mismo nombre que uno con marca también es repetido (ronda de 117 pruebas, 83); y al revés.
    await expect(createProduct(c.ctx.OWNER, { ...p, brand: null })).rejects.toThrow(/Ya hay un producto/);
    await createProduct(c.ctx.OWNER, { ...p, name: "Tónico", brand: null });
    await expect(createProduct(c.ctx.OWNER, { ...p, name: "tonico", brand: "Lumière" })).rejects.toThrow(/Ya hay un producto/);
    const r = await Promise.allSettled([1, 2, 3].map(() => createProduct(c.ctx.OWNER, { ...p, name: "Crema solar", brand: null })));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
});
