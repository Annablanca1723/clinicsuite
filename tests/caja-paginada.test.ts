// Caja con cientos de facturas (ronda de 117 pruebas, 110: se veían 200 de 386 pendientes, sin aviso).
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { addLine, createInvoice, INVOICE_PAGE_SIZE, isOverdue, issueInvoice, listInvoices, openInvoiceCount, registerPayment, setInvoiceService, type InvoiceFilter } from "@/modules/billing";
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
    // Vencía anteayer (a la hora de emisión): ya vencida. La de hoy mismo no lo estaría (M3, prueba aparte).
    await db.invoice.update({ where: { id: ids.overdue }, data: { dueAt: new Date(Date.now() - 2 * 86400_000) } });
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "Invoice" ENABLE TRIGGER USER`);
  }
});

describe("caja paginada", () => {
  /** Recorre todas las páginas «Más antiguas →»; `onPage` simula lo que hace recepción en cada una. */
  async function walk(f: InvoiceFilter, onPage?: (rows: { id: string }[]) => Promise<void>, who = c) {
    const seen: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 100; i++) {
      const r = await listInvoices(who.ctx.RECEPTION, { ...f, after });
      seen.push(...r.rows.map((x) => x.id));
      await onPage?.(r.rows);
      if (!r.nextCursor) break;
      after = r.nextCursor;
    }
    return seen;
  }

  it("todas las facturas se pueden recorrer por páginas, sin repetir ni perder ninguna", async () => {
    const first = await listInvoices(c.ctx.RECEPTION);
    expect(first.total).toBe(DRAFTS + 4);
    expect(first.rows).toHaveLength(INVOICE_PAGE_SIZE);
    expect(first.prevCursor).toBeNull();
    const seen = await walk({});
    expect(seen.length).toBe(DRAFTS + 4);
    expect(new Set(seen).size).toBe(DRAFTS + 4);
  });

  it("«← Más recientes» vuelve exactamente a la página anterior", async () => {
    const p1 = await listInvoices(c.ctx.RECEPTION, { pageSize: 10 });
    const p2 = await listInvoices(c.ctx.RECEPTION, { pageSize: 10, after: p1.nextCursor! });
    const back = await listInvoices(c.ctx.RECEPTION, { pageSize: 10, before: p2.prevCursor! });
    expect(back.rows.map((r) => r.id)).toEqual(p1.rows.map((r) => r.id));
    expect(back.prevCursor).toBeNull();
    expect(back.nextCursor).not.toBeNull();
  });

  it("M1: cobrar una factura en cada página mientras se recorre «Pendientes» no hace que ninguna se salte", async () => {
    const k = await makeClinic();
    for (let i = 0; i < 9; i++) {
      const inv = await createInvoice(k.ctx.RECEPTION, k.patient.id);
      await addLine(k.ctx.RECEPTION, inv.id, { description: "Consulta", quantity: 1, unitPriceRappen: 1000, vatRateBp: 810 });
      await issueInvoice(k.ctx.RECEPTION, inv.id);
    }
    const before = (await listInvoices(k.ctx.RECEPTION, { status: "ISSUED" })).rows.map((r) => r.id);
    expect(before).toHaveLength(9);
    const seen = await walk({ status: "ISSUED", pageSize: 2 }, async (rows) => {
      // Recepción cobra la primera de cada página: sale del filtro «Pendientes».
      if (rows[0]) await registerPayment(k.ctx.RECEPTION, rows[0].id, "CASH", (await db.invoice.findUniqueOrThrow({ where: { id: rows[0].id } })).totalRappen);
    }, k);
    expect([...new Set(seen)].sort()).toEqual([...before].sort());
  });

  it("M1: crear borradores mientras se recorre «Todas» no hace que ninguna salga dos veces", async () => {
    const k = await makeClinic();
    for (let i = 0; i < 30; i++) await createInvoice(k.ctx.RECEPTION, k.patient.id);
    const seen = await walk({ pageSize: 7 }, async () => { await createInvoice(k.ctx.RECEPTION, k.patient.id); }, k);
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
  });

  it("un cursor roto o inventado no rompe la pantalla: se ve la primera página", async () => {
    for (const bad of ["xx", "%%%", Buffer.from("no|válido!").toString("base64url"), "a".repeat(500)]) {
      expect((await listInvoices(c.ctx.RECEPTION, { after: bad })).rows.length).toBe(INVOICE_PAGE_SIZE);
    }
  });

  it("pendientes de cobro: cuántas y cuánto falta, de TODAS (no solo de la página)", async () => {
    const r = await listInvoices(c.ctx.RECEPTION, { status: "ISSUED", pageSize: 1 });
    expect(r.total).toBe(3); // abierta, parcial y vencida
    expect(r.rows).toHaveLength(1);
    expect(r.openRappen).toBe(10000 + 6000 + 5000);
    expect(r.billedRappen).toBe(25000);
  });

  it("M2: «Facturado» no suma anuladas ni borradores; pendiente = emitidas menos lo cobrado", async () => {
    const k = await makeClinic();
    const mk = async (price: number) => {
      const inv = await createInvoice(k.ctx.RECEPTION, k.patient.id);
      await addLine(k.ctx.RECEPTION, inv.id, { description: "Consulta", quantity: 1, unitPriceRappen: price, vatRateBp: 810 });
      return inv;
    };
    const draft = await mk(1000); void draft;
    const open = await issueInvoice(k.ctx.RECEPTION, (await mk(2000)).id);
    const partial = await issueInvoice(k.ctx.RECEPTION, (await mk(3000)).id);
    await registerPayment(k.ctx.RECEPTION, partial.id, "CASH", 1000);
    const paid = await issueInvoice(k.ctx.RECEPTION, (await mk(4000)).id);
    await registerPayment(k.ctx.RECEPTION, paid.id, "CARD", paid.totalRappen);
    const { cancelInvoice } = await import("@/modules/billing");
    const cancelled = await issueInvoice(k.ctx.RECEPTION, (await mk(5000)).id);
    await cancelInvoice(k.ctx.RECEPTION, cancelled.id, "Error en el importe");
    const all = await listInvoices(k.ctx.RECEPTION);
    expect(all.total).toBe(5);
    expect(all.billedRappen).toBe(open.totalRappen + partial.totalRappen + paid.totalRappen);
    expect(all.openRappen).toBe(open.totalRappen + partial.totalRappen - 1000);
    expect((await listInvoices(k.ctx.RECEPTION, { status: "CANCELLED" })).billedRappen).toBe(0);
  });

  it("M3: el último día de pago todavía no está vencida; al día siguiente, sí (hora suiza)", () => {
    // Pagadera hasta el 12.01.2027 (vencimiento guardado con la hora de emisión, 15:30 en Zúrich).
    const inv = { status: "ISSUED", dueAt: new Date("2027-01-12T14:30:00Z") };
    expect(isOverdue(inv, new Date("2027-01-12T22:59:00Z"))).toBe(false); // 23:59 del día 12 en Zúrich
    expect(isOverdue(inv, new Date("2027-01-12T23:00:00Z"))).toBe(true); // 00:00 del día 13
    expect(isOverdue({ ...inv, status: "PAID" }, new Date("2027-02-01T00:00:00Z"))).toBe(false);
  });

  it("vencidas: solo emitidas sin cobrar con el último día de pago ya pasado", async () => {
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
