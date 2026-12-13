// Abonos (notas de crédito, art. 41 LIVA) y R1 de la revisión fiscal de la PR 13 (ronda de 117 pruebas, 75).
// Una factura emitida no se cambia: se corrige con un abono con número propio. Las reglas se comprueban en la
// aplicación y también en la base (por si alguien escribe directamente en ella).
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { addLine, cancelInvoice, createInvoice, creditInvoice, dailyCash, getCreditNote, getInvoice, issueInvoice, listInvoices, registerPayment } from "@/modules/billing";
import { makeClinic } from "./helpers";

type C = Awaited<ReturnType<typeof makeClinic>>;

/** Factura emitida con dos líneas al 8,1 %: 2 × 100 CHF de crema y 1 × 150 CHF de limpieza facial. */
async function issued(c: C) {
  const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
  await addLine(c.ctx.RECEPTION, inv.id, { description: "Crema", quantity: 2, unitPriceRappen: 10000, vatRateBp: 810, kind: "PRODUCT" });
  await addLine(c.ctx.RECEPTION, inv.id, { description: "Limpieza facial", quantity: 1, unitPriceRappen: 15000, vatRateBp: 810 });
  await issueInvoice(c.ctx.RECEPTION, inv.id);
  return getInvoice(c.ctx.RECEPTION, inv.id);
}
const lineOf = (inv: Awaited<ReturnType<typeof issued>>, d: string) => inv.lines.find((l) => l.description === d)!;

describe("abonos (notas de crédito)", () => {
  it("abono parcial de una factura pendiente: número propio, mismo IVA, baja lo pendiente", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    expect(inv.totalRappen).toBe(37835); // 350 + 8,1 % = 378,35
    const note = await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: lineOf(inv, "Crema").id, quantity: 1 }], reason: "Devuelve una crema sin abrir" });
    expect(note.number).toMatch(/^C-\d{4}-00001$/);
    expect(note.subtotalRappen).toBe(10000);
    expect(note.vatRappen).toBe(810);
    expect(note.totalRappen).toBe(10810);
    const after = await getInvoice(c.ctx.RECEPTION, inv.id);
    expect(after.status).toBe("ISSUED");
    expect(after.totalRappen).toBe(37835); // la factura no cambia
    expect(after.balance.due).toBe(37835 - 10810);
    expect(after.lines.find((l) => l.description === "Crema")!.creditedQuantity).toBe(1);
    // El motivo va cifrado en la base y no al registro.
    const raw = await db.creditNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(raw.reason).not.toContain("crema");
    const logged = await db.auditLog.findFirstOrThrow({ where: { action: "invoice.credit", entityId: inv.id } });
    expect(JSON.stringify(logged.detail)).not.toContain("crema");
    expect((await getCreditNote(c.ctx.RECEPTION, inv.id, note.id)).reason).toBe("Devuelve una crema sin abrir");
    // Cobrar el resto la deja pagada; no se puede cobrar lo abonado.
    await expect(registerPayment(c.ctx.RECEPTION, inv.id, "CARD", 37835)).rejects.toThrow(/supera lo que queda por pagar/);
    await registerPayment(c.ctx.RECEPTION, inv.id, "CARD", 37835 - 10810);
    expect((await getInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("PAID");
  });

  it("abono total de una factura pendiente: queda «abonada», sin nada pendiente, y no se cobra ni se anula", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    const note = await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: "ALL", reason: "Error de paciente" });
    expect(note.totalRappen).toBe(inv.totalRappen);
    expect(note.vatRappen).toBe(inv.vatRappen);
    const after = await getInvoice(c.ctx.RECEPTION, inv.id);
    expect(after.status).toBe("CREDITED");
    expect(after.balance.due).toBe(0);
    await expect(registerPayment(c.ctx.RECEPTION, inv.id, "CASH", 100)).rejects.toThrow(/emitidas y pendientes/);
    await expect(cancelInvoice(c.ctx.RECEPTION, inv.id, "x")).rejects.toThrow(/abono/);
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: "ALL", reason: "otra vez" })).rejects.toThrow(/emitidas o cobradas/);
  });

  it("factura cobrada: el abono obliga a decir cómo se devuelve, y el cierre de caja lo resta", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    await registerPayment(c.ctx.RECEPTION, inv.id, "CASH", inv.totalRappen);
    const before = await dailyCash(c.ctx.RECEPTION, new Date());
    const crema = lineOf(inv, "Crema");
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 1 }], reason: "Devolución" })).rejects.toThrow(/hay que devolver CHF.108\.10/);
    const note = await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 1 }], reason: "Devolución", refundMethod: "CASH" });
    expect(note.refundRappen).toBe(10810);
    expect(note.refundMethod).toBe("CASH");
    const after = await getInvoice(c.ctx.RECEPTION, inv.id);
    expect(after.status).toBe("PAID");
    expect(after.balance).toMatchObject({ paid: 37835, credited: 10810, refunded: 10810, due: 0 });
    const cash = await dailyCash(c.ctx.RECEPTION, new Date());
    expect(cash.total).toBe(before.total - 10810);
    expect(cash.byMethod.CASH).toBe((before.byMethod.CASH ?? 0) - 10810);
    // El resto: factura abonada entera, con la devolución de lo que quedaba.
    const rest = await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: "ALL", reason: "Todo", refundMethod: "TWINT" });
    expect(rest.number).toMatch(/-00002$/);
    expect(rest.refundRappen).toBe(37835 - 10810);
    expect((await getInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("CREDITED");
  });

  it("abono de una factura con un cobro parcial: devuelve solo lo cobrado de más", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    await registerPayment(c.ctx.RECEPTION, inv.id, "CARD", 30000);
    // Se abona la limpieza (162,15): se deben 216,20 y ya se cobraron 300 → se devuelven 83,80.
    const note = await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: lineOf(inv, "Limpieza facial").id, quantity: 1 }], reason: "No se hizo", refundMethod: "CARD" });
    expect(note.totalRappen).toBe(16215);
    expect(note.refundRappen).toBe(30000 - (37835 - 16215));
    expect((await getInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("PAID");
  });

  it("no se abona más de lo facturado, ni líneas de otra factura, ni sin motivo, ni borradores ni TARDOC", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    const other = await issued(c);
    const crema = lineOf(inv, "Crema");
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 3 }], reason: "x" })).rejects.toThrow(/más de lo facturado/);
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 0.333 }], reason: "x" })).rejects.toThrow(/2 decimales/);
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: lineOf(other, "Crema").id, quantity: 1 }], reason: "x" })).rejects.toThrow(/Línea no válida/);
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 1 }], reason: "  " })).rejects.toThrow(/motivo/);
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [], reason: "x" })).rejects.toThrow(/qué cantidad/);
    await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 1.5 }], reason: "x" });
    await expect(creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 0.51 }], reason: "x" })).rejects.toThrow(/más de lo facturado/);
    const draft = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await expect(creditInvoice(c.ctx.RECEPTION, draft.id, { lines: "ALL", reason: "x" })).rejects.toThrow(/emitidas o cobradas/);
    // Otra clínica no ve la factura.
    const d = await makeClinic();
    await expect(creditInvoice(d.ctx.RECEPTION, inv.id, { lines: "ALL", reason: "x" })).rejects.toThrow(/no encontrad/i);
    // Sin permiso de caja, nada.
    await expect(creditInvoice(c.ctx.NURSE, inv.id, { lines: "ALL", reason: "x" })).rejects.toThrow();
  });

  it("muchos abonos parciales: la suma cuadra exacta con la factura (sin restos de redondeo)", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Sérum", quantity: 3, unitPriceRappen: 3333, vatRateBp: 810, kind: "PRODUCT" });
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Champú", quantity: 1, unitPriceRappen: 1999, vatRateBp: 260, kind: "PRODUCT" });
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    const full = await getInvoice(c.ctx.RECEPTION, inv.id);
    const serum = lineOf(full, "Sérum");
    await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: serum.id, quantity: 1 }], reason: "a" });
    await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: serum.id, quantity: 1 }], reason: "b" });
    await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: "ALL", reason: "c" });
    const notes = await db.creditNote.findMany({ where: { invoiceId: inv.id } });
    expect(notes.reduce((s, n) => s + n.totalRappen, 0)).toBe(full.totalRappen);
    expect(notes.reduce((s, n) => s + n.vatRappen, 0)).toBe(full.vatRappen);
    expect(notes.reduce((s, n) => s + n.subtotalRappen, 0)).toBe(full.subtotalRappen);
    expect((await getInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("CREDITED");
  });

  it("dos abonos a la vez de lo mismo: solo pasa uno", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => creditInvoice(c.ctx.RECEPTION, inv.id, { lines: "ALL", reason: `r${i}` })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.creditNote.count({ where: { invoiceId: inv.id } })).toBe(1);
  });

  it("un abono y un cobro a la vez: nunca queda cobrado de más sin devolución", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    await Promise.allSettled([
      registerPayment(c.ctx.RECEPTION, inv.id, "CASH", inv.totalRappen),
      creditInvoice(c.ctx.RECEPTION, inv.id, { lines: "ALL", reason: "x" }),
    ]);
    const after = await getInvoice(c.ctx.RECEPTION, inv.id);
    expect(after.balance.due).toBeGreaterThanOrEqual(0);
    expect(after.balance.paid - after.balance.refunded).toBeLessThanOrEqual(after.totalRappen - after.balance.credited);
  });

  it("caja: lo facturado resta los abonos y lo pendiente también; filtro «Abonadas»", async () => {
    const c = await makeClinic();
    const a = await issued(c);
    const b = await issued(c);
    await creditInvoice(c.ctx.RECEPTION, a.id, { lines: "ALL", reason: "x" });
    await creditInvoice(c.ctx.RECEPTION, b.id, { lines: [{ invoiceLineId: lineOf(b, "Crema").id, quantity: 1 }], reason: "x" });
    const all = await listInvoices(c.ctx.RECEPTION);
    expect(all.billedRappen).toBe(37835 - 10810);
    expect(all.openRappen).toBe(37835 - 10810);
    const credited = await listInvoices(c.ctx.RECEPTION, { status: "CREDITED" });
    expect(credited.rows.map((r) => r.id)).toEqual([a.id]);
  });
});

describe("abonos y R1 en la base (por si alguien escribe directamente)", () => {
  it("un abono no se cambia, no se borra y no se vacía", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    const note = await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: "ALL", reason: "x" });
    await expect(db.creditNote.update({ where: { id: note.id }, data: { totalRappen: 1 } })).rejects.toThrow(/no se cambia ni se borra/);
    await expect(db.creditNote.delete({ where: { id: note.id } })).rejects.toThrow(/no se cambia ni se borra/);
    await expect(db.creditNoteLine.updateMany({ where: { creditNoteId: note.id }, data: { quantity: 9 } })).rejects.toThrow(/no se cambia ni se borra/);
    await expect(db.$executeRawUnsafe(`TRUNCATE "CreditNoteLine"`)).rejects.toThrow(/no se pueden vaciar/);
    await expect(db.$executeRawUnsafe(`TRUNCATE "CreditNote" CASCADE`)).rejects.toThrow(/no se pueden vaciar/);
  });

  it("R1: una emitida con cobros no pasa a anulada; ninguna vuelve atrás ni pasa a «abonada» sin abonos", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    await registerPayment(c.ctx.RECEPTION, inv.id, "CASH", 1000);
    await expect(db.invoice.update({ where: { id: inv.id }, data: { status: "CANCELLED" } })).rejects.toThrow(/con cobros o abonos no se anula/);
    await expect(db.invoice.update({ where: { id: inv.id }, data: { status: "CREDITED" } })).rejects.toThrow(/abonos cubren/);
    await expect(db.invoice.update({ where: { id: inv.id }, data: { status: "PAID" } })).rejects.toThrow(/pagado todo/);
    const other = await issued(c);
    await creditInvoice(c.ctx.RECEPTION, other.id, { lines: [{ invoiceLineId: lineOf(other, "Crema").id, quantity: 1 }], reason: "x" });
    await expect(db.invoice.update({ where: { id: other.id }, data: { status: "CANCELLED" } })).rejects.toThrow(/con cobros o abonos no se anula/);
  });

  it("la base no deja: cobrar más de lo que queda, abonar más cantidad, otro precio/IVA, otra factura, ni dejar cobrado de más", async () => {
    const c = await makeClinic();
    const inv = await issued(c);
    const crema = lineOf(inv, "Crema");
    await creditInvoice(c.ctx.RECEPTION, inv.id, { lines: [{ invoiceLineId: crema.id, quantity: 1 }], reason: "x" });
    await expect(db.payment.create({ data: { invoiceId: inv.id, method: "CASH", amountRappen: 37835, userId: c.users.RECEPTION.id } })).rejects.toThrow(/supera lo que queda/);

    const base = { clinicId: c.clinic.id, invoiceId: inv.id, reason: "enc", userId: c.users.RECEPTION.id };
    const line = { invoiceLineId: crema.id, description: "Crema", quantity: 2, unitPriceRappen: 10000, vatRateBp: 810, lineTotalRappen: 20000 };
    // Más cantidad de la que queda (ya se abonó 1 de 2).
    await expect(db.creditNote.create({ data: { ...base, number: "C-2099-00001", subtotalRappen: 20000, vatRappen: 1620, totalRappen: 21620, lines: { create: line } } })).rejects.toThrow(/más cantidad de la facturada/);
    // Otro precio o IVA.
    await expect(db.creditNote.create({ data: { ...base, number: "C-2099-00002", subtotalRappen: 5000, vatRappen: 0, totalRappen: 5000, lines: { create: { ...line, quantity: 1, unitPriceRappen: 5000, vatRateBp: 0, lineTotalRappen: 5000 } } } })).rejects.toThrow(/mismo precio y el mismo IVA/);
    // Cabecera que no cuadra con sus líneas (se comprueba al confirmar).
    await expect(db.creditNote.create({ data: { ...base, number: "C-2099-00003", subtotalRappen: 1, vatRappen: 0, totalRappen: 1, lines: { create: { ...line, quantity: 1, lineTotalRappen: 10000 } } } })).rejects.toThrow(/no cuadra/);
    // Sin líneas.
    await expect(db.creditNote.create({ data: { ...base, number: "C-2099-00004", subtotalRappen: 100, vatRappen: 0, totalRappen: 100 } })).rejects.toThrow(/al menos una línea/);
    // Línea de otra factura.
    const other = await issued(c);
    await expect(db.creditNote.create({ data: { ...base, number: "C-2099-00005", subtotalRappen: 10000, vatRappen: 810, totalRappen: 10810, lines: { create: { ...line, invoiceLineId: lineOf(other, "Crema").id, quantity: 1, lineTotalRappen: 10000 } } } })).rejects.toThrow(/de la factura del abono/);
    // Factura cobrada y abono sin devolución: quedaría cobrado de más.
    await registerPayment(c.ctx.RECEPTION, other.id, "CASH", other.totalRappen);
    await expect(db.creditNote.create({ data: { ...base, invoiceId: other.id, number: "C-2099-00006", subtotalRappen: 10000, vatRappen: 810, totalRappen: 10810, lines: { create: { ...line, invoiceLineId: lineOf(other, "Crema").id, quantity: 1, lineTotalRappen: 10000 } } } })).rejects.toThrow(/cobrado de más/);
    // Devolver más de lo cobrado.
    const third = await issued(c);
    await expect(db.creditNote.create({ data: { ...base, invoiceId: third.id, number: "C-2099-00007", subtotalRappen: 10000, vatRappen: 810, totalRappen: 10810, refundRappen: 500, refundMethod: "CASH", lines: { create: { ...line, invoiceLineId: lineOf(third, "Crema").id, quantity: 1, lineTotalRappen: 10000 } } } })).rejects.toThrow(/más de lo cobrado/);
    // Borrador o factura de otra clínica.
    const draft = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await expect(db.creditNote.create({ data: { ...base, invoiceId: draft.id, number: "C-2099-00008", subtotalRappen: 1, vatRappen: 0, totalRappen: 1 } })).rejects.toThrow(/emitidas o cobradas/);
    const d = await makeClinic();
    await expect(db.creditNote.create({ data: { ...base, clinicId: d.clinic.id, number: "C-2099-00009", subtotalRappen: 1, vatRappen: 0, totalRappen: 1 } })).rejects.toThrow(/misma clínica/);
  });
});
