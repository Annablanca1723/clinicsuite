import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createPatient, getPatient, updatePatient } from "@/modules/patients";
import { addLine, createInvoice, exportBilling, getInvoice, issueInvoice, setInvoiceService } from "@/modules/billing";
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

  it("la factura TARDOC emitida conserva su copia de caja y AVS aunque la ficha pierda la marca (revisión PR 10)", async () => {
    const c = await makeClinic();
    const base = { firstName: "Laura", lastName: "Meier" };
    await updatePatient(c.ctx.RECEPTION, c.patient.id, { ...base, basicInsurance: true, insurer: "CSS", insuranceNumber: "80756", ahvNumber: "756.1234.5678.97" });
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id, "TARDOC");
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Consulta", quantity: 1, unitPriceRappen: 9000, vatRateBp: 0, tardocCode: "AA.00.0010" });
    // El borrador no lleva copia; la emisión sí, y cifrada.
    await expect(db.invoice.update({ where: { id: inv.id }, data: { status: "ISSUED" } })).rejects.toThrow(/copia de caja y AVS/);
    // Sin cita: consta quien hizo el tratamiento (con su GLN), nunca quien emite.
    await expect(issueInvoice(c.ctx.RECEPTION, inv.id)).rejects.toThrow(/profesional/);
    await setInvoiceService(c.ctx.RECEPTION, inv.id, { serviceDate: "2026-12-01", providerId: c.users.DOCTOR.id });
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    const raw = await db.invoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(raw.billedAhvNumber).toMatch(/^v1:/);
    expect(raw.billedInsurer).toMatch(/^v1:/);

    await updatePatient(c.ctx.RECEPTION, c.patient.id, { ...base, basicInsurance: false });
    expect((await db.patient.findUniqueOrThrow({ where: { id: c.patient.id } })).ahvNumber).toBeNull();
    expect(await db.auditLog.count({ where: { action: "patient.insurance_cleared", entityId: c.patient.id } })).toBe(1);
    expect((await getInvoice(c.ctx.RECEPTION, inv.id)).billedInsurer).toBe("CSS");
    const [exp] = await exportBilling(c.ctx.RECEPTION, c.patient.id);
    expect([exp.billedInsurer, exp.billedInsuranceNumber, exp.billedAhvNumber]).toEqual(["CSS", "80756", "756.1234.5678.97"]);
    await expect(db.invoice.update({ where: { id: inv.id }, data: { billedAhvNumber: null } })).rejects.toThrow(/no se pueden cambiar/);
    await expect(db.invoice.update({ where: { id: inv.id }, data: { status: "DRAFT" } })).rejects.toThrow(/volver a borrador/);
  });
});
