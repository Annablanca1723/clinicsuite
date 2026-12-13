// Caja con cientos de facturas (ronda de 117 pruebas, 110: se veían 200 de 386 pendientes, sin aviso).
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { addLine, createInvoice, INVOICE_PAGE_SIZE, issueInvoice, listInvoices, openInvoiceCount, registerPayment, setInvoiceService } from "@/modules/billing";
import { nextIsoDay, parseIsoDay, zurichDayStart } from "@/lib/format";
import { makeClinic } from "./helpers";

let c: Awaited<ReturnType<typeof makeClinic>>;
const DRAFTS = 120;
const ids: Record<string, string> = {};

async function issued(price: number) {
  const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
  await addLine(c.ctx.RECEPTION, inv.id, { description: "Consulta", quantity: 1, unitPriceRappen: price, vatRateBp: 0 });
  await setInvoiceService(c.ctx.RECEPTION, inv.id, { serviceDate: "2026-12-01", providerId: c.users.DOCTOR.id });
  return issueInvoice(c.ctx.RECEPTION, inv.id);
}

beforeAll(async () => {
  c = await makeClinic();
  await db.$executeRaw`
    INSERT INTO "Invoice" ("id", "clinicId", "patientId", "createdAt")
    SELECT 'cp-' || ${c.clinic.id} || '-' || g, ${c.clinic.id}, ${c.patient.id}, now() - (g || ' minutes')::interval
    FROM generate_series(1, ${DRAFTS}) g`;
  ids.open = (await issued(10000)).id;
  ids.partial = (await issued(10000)).id;
  await registerPayment(c.ctx.RECEPTION, ids.partial, "CASH", 4000);
  ids.paid = (await issued(10000)).id;
  await registerPayment(c.ctx.RECEPTION, ids.paid, "CARD", 10000);
  ids.overdue = (await issued(5000)).id;
  // Vencida: el vencimiento es inmutable al emitir, así que se simula con los triggers apagados un momento.
  await db.$executeRawUnsafe(`ALTER TABLE "Invoice" DISABLE TRIGGER USER`);
  try {
    await db.invoice.update({ where: { id: ids.overdue }, data: { dueAt: new Date(Date.now() - 86400_000) } });
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "Invoice" ENABLE TRIGGER USER`);
  }
});

describe("caja paginada", () => {
  it("todas las facturas se pueden recorrer por páginas, sin repetir ni perder ninguna", async () => {
    const first = await listInvoices(c.ctx.RECEPTION);
    expect(first.total).toBe(DRAFTS + 4);
    expect(first.rows).toHaveLength(INVOICE_PAGE_SIZE);
    const seen = new Set<string>();
    for (let page = 1; page <= Math.ceil(first.total / INVOICE_PAGE_SIZE); page++) {
      for (const r of (await listInvoices(c.ctx.RECEPTION, { page })).rows) seen.add(r.id);
    }
    expect(seen.size).toBe(DRAFTS + 4);
  });

  it("pendientes de cobro: cuántas y cuánto falta, de TODAS (no solo de la página)", async () => {
    const r = await listInvoices(c.ctx.RECEPTION, { status: "ISSUED", pageSize: 1 });
    expect(r.total).toBe(3); // abierta, parcial y vencida
    expect(r.rows).toHaveLength(1);
    expect(r.openRappen).toBe(10000 + 6000 + 5000);
    expect(r.sumRappen).toBe(25000);
  });

  it("vencidas: solo emitidas sin cobrar con el vencimiento pasado", async () => {
    const r = await listInvoices(c.ctx.RECEPTION, { overdue: true });
    expect(r.rows.map((i) => i.id)).toEqual([ids.overdue]);
    expect(r.openRappen).toBe(5000);
  });

  it("por fechas (hora suiza, ambos días incluidos) y estado desconocido = todas", async () => {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });
    expect((await listInvoices(c.ctx.RECEPTION, { from: today, to: today, status: "PAID" })).rows.map((i) => i.id)).toEqual([ids.paid]);
    expect((await listInvoices(c.ctx.RECEPTION, { from: "2000-01-01", to: "2000-01-31" })).total).toBe(0);
    expect((await listInvoices(c.ctx.RECEPTION, { status: "LO_QUE_SEA" })).total).toBe(DRAFTS + 4);
    // Fechas imposibles se ignoran (no rompen la pantalla).
    expect((await listInvoices(c.ctx.RECEPTION, { from: "2026-02-31" })).total).toBe(DRAFTS + 4);
  });

  it("«Hoy» cuenta todas las facturas por cerrar, sin límite", async () => {
    expect(await openInvoiceCount(c.ctx.RECEPTION)).toBe(DRAFTS + 3);
  });

  it("solo las facturas de la propia clínica", async () => {
    const other = await makeClinic();
    expect((await listInvoices(other.ctx.RECEPTION)).total).toBe(0);
  });
});

describe("días en hora suiza", () => {
  it("medianoche suiza en invierno y en verano; fechas imposibles rechazadas", () => {
    expect(zurichDayStart("2026-01-15").toISOString()).toBe("2026-01-14T23:00:00.000Z");
    expect(zurichDayStart("2026-07-15").toISOString()).toBe("2026-07-14T22:00:00.000Z");
    expect(zurichDayStart("2026-03-29").toISOString()).toBe("2026-03-28T23:00:00.000Z"); // día del cambio de hora
    expect(nextIsoDay("2026-12-31")).toBe("2027-01-01");
    expect(parseIsoDay("2026-02-31")).toBeNull();
    expect(parseIsoDay("2028-02-29")).toBe("2028-02-29");
    expect(parseIsoDay("abc")).toBeNull();
  });
});
