import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { parseChf } from "@/lib/money";
import { isQrIban, isValidSwissIban, normalizeVatNumber, isValidPostalCode } from "@/lib/swiss";
import { updateClinicBilling, getClinicBilling } from "@/lib/clinic";
import { addLine, cancelInvoice, createInvoice, issueInvoice, mod10Recursive, qrPayload, qrReference, registerPayment, scorReference, setInvoiceLanguage, setInvoiceService } from "@/modules/billing";
import { completeAppointment, createAppointment } from "@/modules/scheduling";
import { serviceVatRateBp, swissDay } from "@/lib/vat";
import { updatePatient } from "@/modules/patients";
import { makeClinic } from "./helpers";

type C = Awaited<ReturnType<typeof makeClinic>>;
// Una «Consulta» sin IVA solo se emite si la hace un profesional sanitario (ronda de 117 pruebas, 77): por
// defecto, la médica de la clínica de pruebas. Con IVA, sin profesional (como una venta de mostrador).
const draftWith = async (c: C, priceRappen: number, vatRateBp = 0) => {
  const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
  if (vatRateBp === 0) await setInvoiceService(c.ctx.RECEPTION, inv.id, { serviceDate: swissDay(new Date()).toISOString().slice(0, 10), providerId: c.users.DOCTOR.id });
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

  it("con IVA hace falta estar inscrita; por encima de 400 CHF, la dirección de la paciente", async () => {
    const c = await makeClinic();
    const withVat = await draftWith(c, 10000, 810);
    await db.clinic.update({ where: { id: c.clinic.id }, data: { vatRegistered: false, vatNumber: null } });
    await expect(issueInvoice(c.ctx.RECEPTION, withVat.id)).rejects.toThrow(/no está inscrito en el IVA/);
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
    const ok = { name: "Clínica Nueva", street: "Seestrasse", houseNumber: "5", postalCode: "8002", town: "Zürich", country: "CH", iban: "CH93 0076 2011 6238 5295 7", vatRegistered: true, vatNumber: "che-123.456.788 mwst", paymentTermDays: "10" };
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

describe("revisión fiscal PR 13: la base de datos guarda la factura", () => {
  it("M1: solo DRAFT→ISSUED/CANCELLED e ISSUED→PAID/CANCELLED; nada vuelve atrás ni nace emitido", async () => {
    const c = await makeClinic();
    const cancelled = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    await cancelInvoice(c.ctx.RECEPTION, cancelled.id, "error de importe");
    await expect(db.invoice.update({ where: { id: cancelled.id }, data: { status: "ISSUED" } })).rejects.toThrow(/no permitido/);
    const paid = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    await registerPayment(c.ctx.RECEPTION, paid.id, "CASH", 9000);
    for (const status of ["ISSUED", "DRAFT", "CANCELLED"] as const) {
      await expect(db.invoice.update({ where: { id: paid.id }, data: { status } })).rejects.toThrow(/no permitido|no puede volver/);
    }
    await expect(db.invoice.create({ data: { clinicId: c.clinic.id, patientId: c.patient.id, status: "ISSUED" } })).rejects.toThrow(/borrador/);
  });

  it("M1: una factura emitida no se borra; un borrador con líneas sí (A5); TRUNCATE nunca", async () => {
    const c = await makeClinic();
    const inv = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    await expect(db.invoice.delete({ where: { id: inv.id } })).rejects.toThrow(/no se borra/);
    const d = await draftWith(c, 1000);
    await db.invoice.delete({ where: { id: d.id } });
    expect(await db.invoiceLine.count({ where: { invoiceId: d.id } })).toBe(0);
    for (const table of ["Invoice", "InvoiceLine", "Payment"]) {
      await expect(db.$executeRawUnsafe(`TRUNCATE "${table}" CASCADE`)).rejects.toThrow(/no se pueden vaciar/);
    }
  });

  it("M2: una línea no se pasa a otra factura (A2)", async () => {
    const c = await makeClinic();
    const inv = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000)).id);
    const d = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await expect(db.invoiceLine.updateMany({ where: { invoiceId: inv.id }, data: { invoiceId: d.id } })).rejects.toThrow(/otra factura/);
    const other = await draftWith(c, 500);
    await expect(db.invoiceLine.updateMany({ where: { invoiceId: other.id }, data: { invoiceId: d.id } })).rejects.toThrow(/otra factura/);
    expect(await db.invoiceLine.count({ where: { invoiceId: inv.id } })).toBe(1);
  });

  it("cobros: solo en facturas emitidas, y después no se cambian ni se borran", async () => {
    const c = await makeClinic();
    const d = await draftWith(c, 9000);
    await expect(db.payment.create({ data: { invoiceId: d.id, method: "CASH", amountRappen: 9000, userId: c.users.RECEPTION.id } })).rejects.toThrow(/emitidas/);
    const inv = await issueInvoice(c.ctx.RECEPTION, d.id);
    await registerPayment(c.ctx.RECEPTION, inv.id, "CASH", 4000);
    await expect(db.payment.updateMany({ where: { invoiceId: inv.id }, data: { amountRappen: 1 } })).rejects.toThrow(/abono/);
    await expect(db.payment.deleteMany({ where: { invoiceId: inv.id } })).rejects.toThrow(/abono/);
  });

  it("M3: con IVA y sin nº de IVA la base tampoco deja emitir", async () => {
    const c = await makeClinic();
    const d = await draftWith(c, 10000, 810);
    await expect(db.invoice.update({
      where: { id: d.id },
      data: { status: "ISSUED", number: "2026-88888", issuedAt: new Date(), dueAt: new Date(), paymentReference: "RF00", serviceDate: new Date(), creditorSnapshot: { name: "x", vatNumber: null } },
    })).rejects.toThrow(/nº de IVA/);
  });

  it("M3: si alguien añade una línea mientras se emite, la emisión espera y lo comprueba con la línea nueva", async () => {
    const c = await makeClinic();
    await db.patient.update({ where: { id: c.patient.id }, data: { street: null, houseNumber: null, postalCode: null, town: null } });
    const d = await draftWith(c, 30000, 0);
    let issuing: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      // La otra persona ya está añadiendo la línea (su transacción tiene la factura con FOR SHARE): el total pasa de 400 CHF.
      await tx.invoiceLine.create({ data: { invoiceId: d.id, description: "Crema", quantity: 1, unitPriceRappen: 20000, vatRateBp: 0, lineTotalRappen: 20000 } });
      issuing = issueInvoice(c.ctx.RECEPTION, d.id).catch((e: Error) => e);
      await new Promise((r) => setTimeout(r, 300));
    });
    const res = await issuing;
    expect(res).toBeInstanceOf(Error);
    expect((res as Error).message).toMatch(/dirección completa/);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("DRAFT");
  });

  it("M3: emitir y añadir una línea a la vez: nunca sale emitida con una línea añadida después", async () => {
    const c = await makeClinic();
    const d = await draftWith(c, 9000, 0);
    const [issued, added] = await Promise.allSettled([
      issueInvoice(c.ctx.RECEPTION, d.id),
      addLine(c.ctx.NURSE, d.id, { description: "Crema", quantity: 1, unitPriceRappen: 3500, vatRateBp: 810 }),
    ]);
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: d.id }, include: { lines: true } });
    expect(inv.status).toBe("ISSUED");
    expect(issued.status).toBe("fulfilled");
    // O entró antes de emitir (y está en el total) o se rechazó.
    if (added.status === "fulfilled") expect(inv.totalRappen).toBe(9000 + 3785);
    else expect(inv.lines).toHaveLength(1);
  });
});

describe("revisión fiscal PR 13: fecha de la prestación, profesional e IVA según quién trata", () => {
  it("M4/M5 sin cita: fecha de hoy y ningún profesional impreso; nunca quien emite", async () => {
    const c = await makeClinic();
    const inv = await issueInvoice(c.ctx.RECEPTION, (await draftWith(c, 9000, 810)).id);
    expect(inv.serviceDate?.toISOString().slice(0, 10)).toBe(swissDay(new Date()).toISOString().slice(0, 10));
    expect(inv.providerId).toBeNull();
    expect((inv.creditorSnapshot as { provider: unknown }).provider).toBeNull();
    await expect(db.invoice.update({ where: { id: inv.id }, data: { serviceDate: new Date("2020-01-01") } })).rejects.toThrow(/no se puede cambiar/);
    await expect(db.invoice.update({ where: { id: inv.id }, data: { providerId: c.users.DOCTOR.id } })).rejects.toThrow(/no se puede cambiar/);
  });

  it("M4/M5 sin cita: se elige fecha y profesional; recepción o fechas futuras no", async () => {
    const c = await makeClinic();
    const d = await draftWith(c, 9000, 810);
    await expect(setInvoiceService(c.ctx.RECEPTION, d.id, { serviceDate: "2026-12-01", providerId: c.users.RECEPTION.id })).rejects.toThrow(/profesional/);
    await expect(setInvoiceService(c.ctx.RECEPTION, d.id, { serviceDate: "2999-01-01", providerId: null })).rejects.toThrow(/futura/);
    await setInvoiceService(c.ctx.RECEPTION, d.id, { serviceDate: "2026-12-01", providerId: c.users.NURSE.id });
    const inv = await issueInvoice(c.ctx.RECEPTION, d.id);
    expect(inv.serviceDate?.toISOString().slice(0, 10)).toBe("2026-12-01");
    expect(inv.providerId).toBe(c.users.NURSE.id);
    expect(inv.creditorSnapshot).toMatchObject({ provider: { name: "NURSE", gln: null } });
  });

  it("con cita: fecha y profesional de la cita, y no se cambian a mano", async () => {
    const c = await makeClinic();
    const startsAt = new Date(); startsAt.setDate(startsAt.getDate() - 2); startsAt.setHours(10, 0, 0, 0);
    const appt = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.facial.id, startsAt, backdated: true });
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    const draft = await db.invoice.findUniqueOrThrow({ where: { appointmentId: appt.id } });
    expect(draft.providerId).toBe(c.users.DOCTOR.id);
    expect(draft.serviceDate?.toISOString().slice(0, 10)).toBe(swissDay(startsAt).toISOString().slice(0, 10));
    await expect(setInvoiceService(c.ctx.RECEPTION, draft.id, { serviceDate: "2026-12-01", providerId: null })).rejects.toThrow(/vienen de la cita/);
    const inv = await issueInvoice(c.ctx.RECEPTION, draft.id);
    expect(inv.creditorSnapshot).toMatchObject({ provider: { name: "DOCTOR", gln: "7601000000002" } });
  });

  it("IVA del tratamiento estético: sin IVA solo si lo hace el médico en persona", async () => {
    const aesthetic = { vatRule: "AESTHETIC" as const, vatRateBp: 810 };
    expect(serviceVatRateBp(aesthetic, { role: "DOCTOR", gln: "7601000000002", glnVerifiedAt: new Date() })).toBe(0);
    expect(serviceVatRateBp(aesthetic, { role: "OWNER", gln: "7601000000002", glnVerifiedAt: new Date() })).toBe(0);
    expect(serviceVatRateBp(aesthetic, { role: "OWNER", gln: null })).toBe(810);
    expect(serviceVatRateBp(aesthetic, { role: "NURSE", gln: null })).toBe(810);
    expect(serviceVatRateBp(aesthetic, { role: "THERAPIST", gln: null })).toBe(810);
    expect(serviceVatRateBp(aesthetic, null)).toBe(810);
    expect(serviceVatRateBp({ vatRule: "FIXED", vatRateBp: 260 }, { role: "DOCTOR", gln: "x" })).toBe(260);
    const curative = { vatRule: "CURATIVE" as const, vatRateBp: 0 };
    expect(serviceVatRateBp(curative, { role: "NURSE", gln: null })).toBe(0);
    expect(serviceVatRateBp(curative, { role: "DOCTOR", gln: "7601000000002", glnVerifiedAt: new Date() })).toBe(0);
    // GLN sin comprobar en MedReg: no es médico (PR 29), lleva IVA.
    expect(serviceVatRateBp(curative, { role: "DOCTOR", gln: "7601000000002", glnVerifiedAt: null })).toBe(810);
    expect(serviceVatRateBp(curative, { role: "THERAPIST", gln: null })).toBe(810);
    expect(serviceVatRateBp(curative, null)).toBe(810);

    // De punta a punta: la misma cita estética hecha por enfermería lleva 8,1 %.
    const c = await makeClinic();
    const laser = await db.service.create({ data: { clinicId: c.clinic.id, name: "Láser estético", durationMin: 30, priceRappen: 20000, vatRateBp: 810, vatRule: "AESTHETIC" } });
    const startsAt = new Date(); startsAt.setDate(startsAt.getDate() - 1); startsAt.setHours(9, 0, 0, 0);
    const byNurse = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.NURSE.id, serviceId: laser.id, startsAt, backdated: true });
    await completeAppointment(c.ctx.RECEPTION, byNurse.id);
    expect((await db.invoiceLine.findFirstOrThrow({ where: { invoice: { appointmentId: byNurse.id } } })).vatRateBp).toBe(810);
    startsAt.setHours(11);
    const byDoctor = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: laser.id, startsAt, backdated: true });
    await completeAppointment(c.ctx.RECEPTION, byDoctor.id);
    expect((await db.invoiceLine.findFirstOrThrow({ where: { invoice: { appointmentId: byDoctor.id } } })).vatRateBp).toBe(0);
  });

  it("S5/S6: cantidades con más de 2 decimales, importes enormes y facturas de 0 CHF", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    const line = { description: "X", quantity: 1, unitPriceRappen: 100000, vatRateBp: 0 };
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...line, quantity: 1.005 })).rejects.toThrow(/2 decimales/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...line, quantity: 10_000, unitPriceRappen: 100_000_000 })).rejects.toThrow(/demasiado alto/);
    // Una línea de 0 CHF ya no se deja añadir (ronda de 117 pruebas, 68); si llega por otra vía, no se emite.
    await expect(draftWith(c, 0)).rejects.toThrow(/Falta el precio/);
    const zero = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await db.invoiceLine.create({ data: { invoiceId: zero.id, description: "Regalo", quantity: 1, unitPriceRappen: 0, vatRateBp: 810, lineTotalRappen: 0 } });
    await expect(issueInvoice(c.ctx.RECEPTION, zero.id)).rejects.toThrow(/0 CHF/);
  });
});

describe("revisión fiscal PR 13: caracteres del QR (S4)", () => {
  it("admite Latin Extended-A y Ș ș Ț ț; lo demás se sustituye", () => {
    const p = qrPayload({
      iban: "CH4431999123000889012",
      creditor: { name: "Praxis Dr. Łukasz Wiśniewski", street: "Rue de l'Hôpital", houseNumber: "1", postalCode: "1700", town: "Fribourg", country: "CH" },
      amountRappen: 100, debtor: { name: "Ștefan Țepeș", street: "Strada", houseNumber: "2", postalCode: "8000", town: "Zürich", country: "CH" },
      reference: { type: "QRR", value: qrReference("2026-00001") }, message: "€ 😀",
    }).split("\n");
    expect(p[5]).toBe("Praxis Dr. Łukasz Wiśniewski");
    expect(p[21]).toBe("Ștefan Țepeș");
    expect(p[29]).toBe("€ .");
  });
});

describe("2ª ronda de pruebas N1: centros no sujetos a IVA", () => {
  it("ajustes: inscrita exige nº de IVA; no sujeta lo borra; mensajes en español", async () => {
    const c = await makeClinic();
    const base = { name: "Instituto", street: "Seestrasse", houseNumber: "5", postalCode: "8002", town: "Zürich", country: "CH", iban: "CH9300762011623852957", paymentTermDays: "30" };
    await expect(updateClinicBilling(c.ctx.OWNER, { ...base, vatRegistered: true, vatNumber: null })).rejects.toThrow(/escribe el nº de IVA/);
    await updateClinicBilling(c.ctx.OWNER, { ...base, vatRegistered: false, vatNumber: "CHE-123.456.788 MWST" });
    expect(await getClinicBilling(c.ctx.OWNER)).toMatchObject({ vatRegistered: false, vatNumber: null });
    await expect(updateClinicBilling(c.ctx.OWNER, { ...base, vatRegistered: false, paymentTermDays: "-1" })).rejects.toThrow(/no puede ser negativo/);
    await expect(updateClinicBilling(c.ctx.OWNER, { ...base, vatRegistered: false, paymentTermDays: "500" })).rejects.toThrow(/120 días/);
    // La base no admite estar inscrita sin número, ni lo contrario.
    await expect(db.clinic.update({ where: { id: c.clinic.id }, data: { vatRegistered: true } })).rejects.toThrow();
  });

  it("sin IVA: las líneas y la factura de la cita van al 0 % y se emite sin bloquearse", async () => {
    const c = await makeClinic();
    await db.clinic.update({ where: { id: c.clinic.id }, data: { vatRegistered: false, vatNumber: null } });
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Corte", quantity: 1, unitPriceRappen: 8000, vatRateBp: 810 });
    expect((await db.invoiceLine.findFirstOrThrow({ where: { invoiceId: inv.id } })).vatRateBp).toBe(0);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 1, vatRateBp: 810, lineTotalRappen: 1 } })).rejects.toThrow(/no está inscrito/);
    const issued = await issueInvoice(c.ctx.RECEPTION, inv.id);
    expect([issued.totalRappen, issued.vatRappen]).toEqual([8000, 0]);
    expect(issued.creditorSnapshot).toMatchObject({ vatNumber: null });

    const startsAt = new Date(); startsAt.setDate(startsAt.getDate() - 1); startsAt.setHours(10, 0, 0, 0);
    const appt = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.THERAPIST.id, serviceId: c.services.facial.id, startsAt, backdated: true });
    await completeAppointment(c.ctx.RECEPTION, appt.id);
    const draft = await db.invoice.findUniqueOrThrow({ where: { appointmentId: appt.id }, include: { lines: true } });
    expect(draft.lines[0].vatRateBp).toBe(0);
    expect((await issueInvoice(c.ctx.RECEPTION, draft.id)).totalRappen).toBe(15000);
  });
});

describe("idioma de la factura (S3, ronda de 117 pruebas, 72)", () => {
  it("por defecto el del cantón; en el borrador se elige otro, se copia al emitir y ya no cambia", async () => {
    const c = await makeClinic();
    const a = await draftWith(c, 9000, 810);
    await issueInvoice(c.ctx.RECEPTION, a.id);
    expect(((await db.invoice.findUniqueOrThrow({ where: { id: a.id } })).creditorSnapshot as { language: string }).language).toBe("de");

    const b = await draftWith(c, 9000, 810);
    await setInvoiceLanguage(c.ctx.RECEPTION, b.id, "fr");
    await issueInvoice(c.ctx.RECEPTION, b.id);
    expect(((await db.invoice.findUniqueOrThrow({ where: { id: b.id } })).creditorSnapshot as { language: string }).language).toBe("fr");
    await expect(setInvoiceLanguage(c.ctx.RECEPTION, b.id, "it")).rejects.toThrow(/borrador/);
    await expect(db.invoice.update({ where: { id: b.id }, data: { language: "it" } })).rejects.toThrow(/idioma de una factura emitida/);

    const e = await draftWith(c, 9000, 810);
    await setInvoiceLanguage(c.ctx.RECEPTION, e.id, "en");
    await setInvoiceLanguage(c.ctx.RECEPTION, e.id, null); // vuelve al del cantón
    expect((await db.invoice.findUniqueOrThrow({ where: { id: e.id } })).language).toBeNull();
    // Idiomas que la QR-factura no admite: ni por la aplicación ni directamente en la base.
    await expect(setInvoiceLanguage(c.ctx.RECEPTION, e.id, "es" as never)).rejects.toThrow(/Idioma no válido/);
    await expect(db.invoice.update({ where: { id: e.id }, data: { language: "es" } })).rejects.toThrow(/Invoice_language_valid/);
    await expect(setInvoiceLanguage(c.ctx.NURSE, e.id, "fr")).rejects.toThrow();
  });
});
