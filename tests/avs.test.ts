import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createPatient, getPatient, updatePatient } from "@/modules/patients";
import { createInvoice } from "@/modules/billing";
import { makeClinic } from "./helpers";

describe("AVS solo para facturar al seguro básico (art. 153c LAVS)", () => {
  it("sin la marca de seguro básico no se guardan AVS, nº de asegurado ni caja", async () => {
    const c = await makeClinic();
    const p = await createPatient(c.ctx.RECEPTION, { firstName: "Eva", lastName: "Roth", insurer: "CSS", insuranceNumber: "123", ahvNumber: "756.1234.5678.97" });
    const raw = await db.patient.findUniqueOrThrow({ where: { id: p.id } });
    expect([raw.basicInsurance, raw.insurer, raw.insuranceNumber, raw.ahvNumber]).toEqual([false, null, null, null]);
  });

  it("con la marca se guardan (cifrados); al quitarla se borran", async () => {
    const c = await makeClinic();
    const base = { firstName: "Eva", lastName: "Roth" };
    const p = await createPatient(c.ctx.RECEPTION, { ...base, basicInsurance: true, insurer: "CSS", ahvNumber: "756.1234.5678.97" });
    expect((await getPatient(c.ctx.RECEPTION, p.id)).ahvNumber).toBe("756.1234.5678.97");
    expect((await db.patient.findUniqueOrThrow({ where: { id: p.id } })).ahvNumber).toMatch(/^v1:/);
    await updatePatient(c.ctx.RECEPTION, p.id, { ...base, basicInsurance: false, insurer: "CSS", ahvNumber: "756.1234.5678.97" });
    const raw = await db.patient.findUniqueOrThrow({ where: { id: p.id } });
    expect([raw.insurer, raw.ahvNumber]).toEqual([null, null]);
  });

  it("la base de datos no admite AVS sin la marca, y no hay factura TARDOC sin ella", async () => {
    const c = await makeClinic();
    await expect(db.patient.update({ where: { id: c.patient.id }, data: { ahvNumber: "v1:x" } })).rejects.toThrow();
    await expect(createInvoice(c.ctx.RECEPTION, c.patient.id, "TARDOC")).rejects.toThrow(/seguro básico/);
    expect((await createInvoice(c.ctx.RECEPTION, c.patient.id)).billingType).toBe("PRIVATE");
  });
});
