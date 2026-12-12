import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { parseChf } from "@/lib/money";
import { isQrIban, isValidSwissIban, normalizeVatNumber, isValidPostalCode } from "@/lib/swiss";
import { updateClinicBilling, getClinicBilling } from "@/lib/clinic";
import { addLine, createInvoice, issueInvoice, mod10Recursive, qrPayload, qrReference, scorReference } from "@/modules/billing";
import { updatePatient } from "@/modules/patients";
import { makeClinic } from "./helpers";

type C = Awaited<ReturnType<typeof makeClinic>>;
const draftWith = async (c: C, priceRappen: number, vatRateBp = 0) => {
  const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
  await addLine(c.ctx.RECEPTION, inv.id, { description: "Consulta", quantity: 1, unitPriceRappen: priceRappen, vatRateBp });
  return inv;
};

describe("validaciones suizas de facturación", () => {
  it("IBAN, QR-IBAN, nº de IVA y código postal", () => {
    expect(isValidSwissIban("CH93 0076 2011 6238 5295 7")).toBe(true);
    expect(isValidSwissIban("CH93 0076 2011 6238 5295 8")).toBe(false); // dígito cambiado
    expect(isValidSwissIban("DE89370400440532013000")).toBe(false); // no suiza
    expect(isQrIban("CH4431999123000889012")).toBe(true);
    expect(isQrIban("CH9300762011623852957")).toBe(false);
    expect(normalizeVatNumber("che-123.456.788 mwst")).toBe("CHE-123.456.788 MWST");
    expect(normalizeVatNumber("CHE123456788 TVA")).toBe("CHE-123.456.788 TVA");
    expect(normalizeVatNumber("CHE-123.456.789 MWST")).toBeNull(); // dígito de control incorrecto
    expect(normalizeVatNumber("CHE-123.456.788")).toBeNull(); // falta MWST/TVA/IVA
    expect(isValidPostalCode("8001", "CH")).toBe(true);
    expect(isValidPostalCode("801", "CH")).toBe(false);
  });

  it("referencias de pago: QR (módulo 10 recursivo) e ISO 11649 (ejemplos oficiales)", () => {
    expect(mod10Recursive("21000000000313947143000901")).toBe(7); // ejemplo de la guía de SIX
    expect(qrReference("2026-00012")).toMatch(/^\d{27}$/);
    expect(qrReference("2026-00012").slice(-1)).toBe(String(mod10Recursive(qrReference("2026-00012").slice(0, 26))));
    expect(scorReference("539007547034")).toBe("RF18539007547034"); // ejemplo de la norma ISO 11649
  });

  it("contenido del código QR (v2.3, dirección estructurada)", () => {
    const lines = qrPayload({
      iban: "CH44 3199 9123 0008 8901 2",
      creditor: { name: "Clínica Lumen", street: "Bahnhofstrasse", houseNumber: "12", postalCode: "8001", town: "Zürich", country: "CH" },
      amountRappen: 45050,
      debtor: { name: "Laura Meier", street: "Musterweg", houseNumber: "3", postalCode: "8004", town: "Zürich", country: "CH" },
      reference: { type: "QRR", value: qrReference("2026-00012") },
      message: "Rechnung 2026-00012",
    }).split("\n");
    expect(lines).toHaveLength(31);
    expect(lines.slice(0, 4)).toEqual(["SPC", "0200", "1", "CH4431999123000889012"]);
    expect(lines.slice(4, 11)).toEqual(["S", "Clínica Lumen", "Bahnhofstrasse", "12", "8001", "Zürich", "CH"]);
    expect(lines.slice(18, 20)).toEqual(["450.50", "CHF"]);
    expect(lines[20]).toBe("S");
    expect(lines[27]).toBe("QRR");
    expect(lines[30]).toBe("EPD");
  });
});

describe("importes escritos a mano (F7)", () => {
  it("«abc», negativos o formatos raros no se convierten en 0", () => {
    expect(parseChf("45")).toBe(4500);
    expect(parseChf("45,50")).toBe(4550);
    expect(parseChf("CHF 1'200.00")).toBe(120000);
    for (const bad of ["abc", "", "-5", "4.5.6", "12,345", "1e3"]) expect(() => parseChf(bad), bad).toThrow(/Importe no válido/);
  });

  it("el servicio rechaza cantidades y precios que no son números", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    const line = { description: "X", quantity: 1, unitPriceRappen: 1000, vatRateBp: 0 };
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...line, quantity: Number.NaN })).rejects.toThrow(/cantidad/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...line, unitPriceRappen: Number.NaN })).rejects.toThrow(/Precio/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...line, unitPriceRappen: -100 })).rejects.toThrow(/Precio/);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: -1, vatRateBp: 0, lineTotalRappen: -1 } })).rejects.toThrow(/no válidos/);
  });
});

describe("factura válida al emitir (F5, art. 26 LIVA, QR-factura)", () => {
  it("sin dirección o IBAN de la clínica no se emite", async () => {
    const c = await makeClinic();
    await db.clinic.update({ where: { id: c.clinic.id }, data: { iban: null } });
    await expect(issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id)).rejects.toThrow(/datos de facturación de la clínica/);
  });

  it("con IVA hace falta el nº de IVA; por encima de 400 CHF, la dirección de la paciente", async () => {
    const c = await makeClinic();
    await db.clinic.update({ where: { id: c.clinic.id }, data: { vatNumber: null } });
    await expect(issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 10000, 810)).id)).rejects.toThrow(/nº de IVA/);
    await db.patient.update({ where: { id: c.patient.id }, data: { street: null, houseNumber: null, postalCode: null, town: null } });
    await expect(issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 45000)).id)).rejects.toThrow(/dirección completa de la paciente/);
    // Hasta 400 CHF basta sin dirección: la QR-factura deja «pagable por» en blanco.
    const small = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    expect(small.debtorSnapshot).toEqual({ name: "Laura Meier", address: null });
  });

  it("al emitir: vencimiento, referencia, copia del emisor (con médico y GLN) y de la paciente", async () => {
    const c = await makeClinic();
    const inv = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 45000)).id);
    expect(Math.round((inv.dueAt!.getTime() - inv.issuedAt!.getTime()) / 86_400_000)).toBe(30);
    expect(inv.paymentReference).toBe(scorReference(inv.number!)); // IBAN normal → RF
    expect(inv.creditorSnapshot).toMatchObject({ name: c.clinic.name, street: "Bahnhofstrasse", postalCode: "8001", iban: "CH9300762011623852957", vatNumber: "CHE-123.456.788 MWST", language: "de" });
    expect(inv.debtorSnapshot).toMatchObject({ name: "Laura Meier", address: { street: "Musterweg", postalCode: "8004", town: "Zürich", country: "CH" } });
    // Con QR-IBAN la referencia es QR (27 cifras).
    await db.clinic.update({ where: { id: c.clinic.id }, data: { iban: "CH4431999123000889012" } });
    const qr = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    expect(qr.paymentReference).toBe(qrReference(qr.number!));
  });

  it("una factura emitida no cambia: ni importes, ni vencimiento, ni partes, ni líneas", async () => {
    const c = await makeClinic();
    const inv = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    for (const data of [{ totalRappen: 1 }, { dueAt: new Date() }, { paymentReference: "x" }, { debtorSnapshot: { name: "Otra" } }, { number: "2026-99999" }]) {
      await expect(db.invoice.update({ where: { id: inv.id }, data })).rejects.toThrow(/no se puede cambiar/);
    }
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 1, vatRateBp: 0, lineTotalRappen: 1 } })).rejects.toThrow(/emitida/);
    await expect(db.invoiceLine.deleteMany({ where: { invoiceId: inv.id } })).rejects.toThrow(/emitida/);
    // Emitir sin los datos (escribiendo en la base) tampoco.
    const d = await draftWith(c, 1000);
    await expect(db.invoice.update({ where: { id: d.id }, data: { status: "ISSUED", number: "2026-77777", issuedAt: new Date() } })).rejects.toThrow(/vencimiento/);
  });

  it("ajustes: solo dirección; IBAN y nº de IVA comprobados; las facturas emitidas guardan los datos antiguos", async () => {
    const c = await makeClinic();
    const before = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    const ok = { name: "Clínica Nueva", street: "Seestrasse", houseNumber: "5", postalCode: "8002", town: "Zürich", country: "CH", iban: "CH93 0076 2011 6238 5295 7", vatNumber: "che-123.456.788 mwst", paymentTermDays: "10" };
    await expect(updateClinicBilling(c.ctx.RECEPTION, ok)).rejects.toThrow(/Sin permiso/);
    await expect(updateClinicBilling(c.ctx.OWNER, { ...ok, iban: "CH93 0076 2011 6238 5295 8" })).rejects.toThrow(/IBAN no válido/);
    await expect(updateClinicBilling(c.ctx.OWNER, { ...ok, vatNumber: "CHE-123.456.789 MWST" })).rejects.toThrow(/IVA no válido/);
    await expect(updateClinicBilling(c.ctx.OWNER, { ...ok, postalCode: "80" })).rejects.toThrow(/código postal/);
    await updateClinicBilling(c.ctx.OWNER, ok);
    expect(await getClinicBilling(c.ctx.OWNER)).toMatchObject({ name: "Clínica Nueva", iban: "CH9300762011623852957", vatNumber: "CHE-123.456.788 MWST", paymentTermDays: 10 });
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "clinic.billing_update", clinicId: c.clinic.id } });
    expect(JSON.stringify(log.detail)).not.toContain("CH93");
    expect((await db.invoice.findUniqueOrThrow({ where: { id: before.id } })).creditorSnapshot).toMatchObject({ street: "Bahnhofstrasse" });
  });

  it("ficha: una dirección a medias no se guarda", async () => {
    const c = await makeClinic();
    await expect(updatePatient(c.ctx.RECEPTION, c.patient.id, { firstName: "Laura", lastName: "Meier", street: "Musterweg", postalCode: null, town: null })).rejects.toThrow(/calle, código postal y población/);
    await expect(updatePatient(c.ctx.RECEPTION, c.patient.id, { firstName: "Laura", lastName: "Meier", street: "Musterweg", postalCode: "84", town: "Zürich" })).rejects.toThrow(/código postal/);
  });
});
