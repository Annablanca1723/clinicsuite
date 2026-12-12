import type { BillingType, Patient, PaymentMethod, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decryptOpt, encryptOpt } from "@/lib/crypto";
import { assertCan } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { invoiceTotals, lineNet } from "@/lib/money";
import type { DomainEvents } from "@/lib/events";
import type { Ctx } from "@/lib/context";
import { assertPatient, billingAddress, billsBasicInsurance, insuranceForInvoice } from "@/modules/patients";
import { clinicIssuer, invoiceLanguage } from "@/lib/clinic";
import { referenceFor } from "./qrbill";
import { tardocConnector, validateTardoc } from "./tardoc";

type Tx = Prisma.TransactionClient;

export async function listInvoices(ctx: Ctx, status?: string) {
  assertCan(ctx, "billing.view");
  const rows = await db.invoice.findMany({
    where: { clinicId: ctx.clinicId, ...(status && { status: status as never }) },
    include: { patient: { select: { firstName: true, lastName: true } }, payments: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  await audit(ctx, "invoice.list", "Invoice", null, { status: status ?? null, count: rows.length });
  return rows;
}

export async function getInvoice(ctx: Ctx, id: string) {
  assertCan(ctx, "billing.view");
  const inv = await db.invoice.findFirst({
    where: { id, clinicId: ctx.clinicId },
    include: { lines: true, payments: true, patient: true, appointment: { include: { practitioner: true, service: true } }, clinic: true },
  });
  if (!inv) throw new NotFoundError("Factura");
  await audit(ctx, "invoice.view", "Invoice", id, { patientId: inv.patientId });
  return { ...inv, cancelReason: decryptOpt(inv.cancelReason), billedInsurer: decryptOpt(inv.billedInsurer), totals: invoiceTotals(inv.lines.map((l) => ({ ...l, quantity: Number(l.quantity) }))) };
}

export async function listPatientInvoices(ctx: Ctx, patientId: string) {
  assertCan(ctx, "billing.view");
  const rows = await db.invoice.findMany({ where: { patientId, clinicId: ctx.clinicId }, orderBy: { createdAt: "desc" } });
  await audit(ctx, "invoice.list_patient", "Patient", patientId, { count: rows.length });
  return rows;
}

export async function invoiceForAppointment(ctx: Ctx, appointmentId: string) {
  assertCan(ctx, "billing.view");
  const inv = await db.invoice.findFirst({ where: { appointmentId, clinicId: ctx.clinicId } });
  if (inv) await audit(ctx, "invoice.view_appointment", "Invoice", inv.id, { patientId: inv.patientId });
  return inv ? { ...inv, cancelReason: decryptOpt(inv.cancelReason) } : null;
}

/**
 * Reacción a «appointment.completed»: crea la factura en borrador con el servicio.
 * Corre dentro de la transacción de la agenda. Es idempotente: si ya hay factura, no duplica.
 */
export async function onAppointmentCompleted(tx: Tx, ctx: Ctx, e: DomainEvents["appointment.completed"]) {
  const existing = await tx.invoice.findUnique({ where: { appointmentId: e.appointmentId } });
  if (existing) return;
  const t = invoiceTotals([{ quantity: 1, unitPriceRappen: e.service.priceRappen, vatRateBp: e.service.vatRateBp }]);
  const inv = await tx.invoice.create({
    data: {
      clinicId: ctx.clinicId,
      patientId: e.patientId,
      appointmentId: e.appointmentId,
      billingType: e.service.billingType,
      subtotalRappen: t.subtotal,
      vatRappen: t.vat,
      totalRappen: t.total,
      lines: {
        create: {
          description: e.service.name,
          quantity: 1,
          unitPriceRappen: e.service.priceRappen,
          vatRateBp: e.service.vatRateBp,
          tardocCode: e.service.tardocCode,
          lineTotalRappen: e.service.priceRappen,
        },
      },
    },
  });
  await audit(ctx, "invoice.create", "Invoice", inv.id, { from: "appointment.completed" }, tx);
}

export async function exportBilling(ctx: Ctx, patientId: string) {
  assertCan(ctx, "billing.view");
  const rows = await db.invoice.findMany({ where: { patientId, clinicId: ctx.clinicId }, include: { lines: true, payments: true } });
  await audit(ctx, "invoice.export", "Patient", patientId, { count: rows.length });
  return rows.map((r) => ({
    ...r, cancelReason: decryptOpt(r.cancelReason),
    billedInsurer: decryptOpt(r.billedInsurer), billedInsuranceNumber: decryptOpt(r.billedInsuranceNumber), billedAhvNumber: decryptOpt(r.billedAhvNumber),
  }));
}

export async function createInvoice(ctx: Ctx, patientId: string, billingType: BillingType = "PRIVATE") {
  assertCan(ctx, "billing.edit");
  if (billingType === "TARDOC" && ctx.edition !== "MEDICAL") throw new BusinessError("Esta edición no factura por TARDOC");
  await assertPatient(ctx, patientId);
  if (billingType === "TARDOC" && !(await billsBasicInsurance(ctx, patientId))) {
    throw new BusinessError("Para facturar por TARDOC marca en la ficha que factura al seguro básico y completa caja y AVS");
  }
  const inv = await db.invoice.create({ data: { clinicId: ctx.clinicId, patientId, billingType } });
  await audit(ctx, "invoice.create", "Invoice", inv.id);
  return inv;
}

async function draft(ctx: Ctx, id: string) {
  const inv = await db.invoice.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!inv) throw new NotFoundError("Factura");
  if (inv.status !== "DRAFT") throw new BusinessError("Solo se pueden cambiar facturas en borrador");
  return inv;
}

async function recompute(tx: Tx, invoiceId: string) {
  const lines = await tx.invoiceLine.findMany({ where: { invoiceId } });
  const t = invoiceTotals(lines.map((l) => ({ ...l, quantity: Number(l.quantity) })));
  await tx.invoice.update({
    where: { id: invoiceId },
    data: { subtotalRappen: t.subtotal, vatRappen: t.vat, totalRappen: t.total },
  });
}

export async function addLine(
  ctx: Ctx,
  invoiceId: string,
  line: { description: string; quantity: number; unitPriceRappen: number; vatRateBp: number; tardocCode?: string | null },
) {
  assertCan(ctx, "billing.edit");
  await draft(ctx, invoiceId);
  if (!line.description.trim()) throw new BusinessError("Falta la descripción");
  if (!Number.isFinite(line.quantity) || !(line.quantity > 0) || line.quantity > 10_000) throw new BusinessError("La cantidad debe ser un número mayor que cero");
  if (!Number.isInteger(line.unitPriceRappen) || line.unitPriceRappen < 0 || line.unitPriceRappen > 100_000_000) throw new BusinessError("Precio no válido");
  if (![0, 260, 380, 810].includes(line.vatRateBp)) throw new BusinessError("Tipo de IVA no válido en Suiza");
  await db.$transaction(async (tx) => {
    await tx.invoiceLine.create({ data: { ...line, invoiceId, lineTotalRappen: lineNet(line) } });
    await recompute(tx, invoiceId);
  });
}

export async function removeLine(ctx: Ctx, invoiceId: string, lineId: string) {
  assertCan(ctx, "billing.edit");
  await draft(ctx, invoiceId);
  await db.$transaction(async (tx) => {
    await tx.invoiceLine.deleteMany({ where: { id: lineId, invoiceId } });
    await recompute(tx, invoiceId);
  });
}

/** Emitir: asigna número correlativo por año (sin huecos) y, si es TARDOC, la envía al conector. */
export async function issueInvoice(ctx: Ctx, id: string) {
  assertCan(ctx, "billing.edit");
  const inv = await draft(ctx, id);
  const lineCount = await db.invoiceLine.count({ where: { invoiceId: id } });
  if (lineCount === 0) throw new BusinessError("La factura no tiene líneas");

  const loadFull = () =>
    db.invoice.findUniqueOrThrow({
      where: { id },
      include: { lines: true, patient: true, appointment: { include: { practitioner: true } } },
    });
  const providerOf = async (full: Awaited<ReturnType<typeof loadFull>>) =>
    full.appointment?.practitioner ?? (await db.user.findUniqueOrThrow({ where: { id: ctx.userId } }));

  // TARDOC: se valida ANTES de numerar, para no dejar facturas emitidas que la caja rechazaría.
  if (inv.billingType === "TARDOC") {
    const full = await loadFull();
    const errors = validateTardoc({ invoice: full, patient: full.patient, provider: await providerOf(full) });
    if (errors.length) throw new BusinessError(errors.join(". "));
  }

  // Factura válida (art. 26 LIVA y QR-factura): quién factura, a quién, IVA, vencimiento y referencia.
  const issuer = await clinicIssuer(ctx);
  const lines = await db.invoiceLine.findMany({ where: { invoiceId: id } });
  if (lines.some((l) => l.vatRateBp > 0) && !issuer.vatNumber) {
    throw new BusinessError("Para cobrar IVA, la factura necesita el nº de IVA de la clínica (Ajustes › Facturación)");
  }
  const debtor = await billingAddress(inv.patientId);
  const totals = invoiceTotals(lines.map((l) => ({ ...l, quantity: Number(l.quantity) })));
  // Hasta 400 CHF basta un tique sin destinatario (art. 26 al. 3 LIVA); por encima, hace falta su dirección.
  if (!debtor.address && totals.total > 40_000) {
    throw new BusinessError("Falta la dirección completa de la paciente (calle, código postal y población) para una factura de más de 400 CHF");
  }
  const draftFull = await loadFull();
  const provider = await providerOf(draftFull);

  const year = new Date().getFullYear();
  const issued = await db.$transaction(async (tx) => {
    const counter = await tx.invoiceCounter.upsert({
      where: { clinicId_year: { clinicId: ctx.clinicId, year } },
      create: { clinicId: ctx.clinicId, year, last: 1 },
      update: { last: { increment: 1 } },
    });
    const number = `${year}-${String(counter.last).padStart(5, "0")}`;
    // TARDOC: copia de los datos de seguro con los que se emite (la ficha puede cambiar después).
    const billed = inv.billingType === "TARDOC" ? await billedInsuranceCopy(tx, inv.patientId) : {};
    const issuedAt = new Date();
    const dueAt = new Date(issuedAt.getTime() + issuer.paymentTermDays * 86_400_000);
    const creditorSnapshot = {
      name: issuer.name, street: issuer.street, houseNumber: issuer.houseNumber, postalCode: issuer.postalCode, town: issuer.town,
      country: issuer.country, iban: issuer.iban, vatNumber: issuer.vatNumber, language: invoiceLanguage(issuer.canton),
      provider: { name: provider.name, gln: provider.gln ?? null },
    };
    const debtorSnapshot = { name: debtor.name, address: debtor.address };
    const out = await tx.invoice.update({
      where: { id },
      data: {
        status: "ISSUED", number, issuedAt, dueAt, paymentReference: referenceFor(issuer.iban, number).value,
        creditorSnapshot, debtorSnapshot, ...billed,
      },
    });
    await audit(ctx, "invoice.issue", "Invoice", id, { number }, tx);
    return out;
  });

  if (inv.billingType === "TARDOC") {
    const full = await loadFull();
    const provider = await providerOf(full);
    const res = await tardocConnector().submit({ invoice: full, patient: billedPatient(full), provider });
    await db.invoice.update({ where: { id }, data: { externalRef: res.externalRef } });
    await audit(ctx, "invoice.tardoc_submit", "Invoice", id, res);
  }
  return issued;
}

export async function registerPayment(ctx: Ctx, invoiceId: string, method: PaymentMethod, amountRappen: number) {
  assertCan(ctx, "billing.edit");
  if (!(amountRappen > 0)) throw new BusinessError("El importe debe ser mayor que cero");
  const inv = await db.invoice.findFirst({ where: { id: invoiceId, clinicId: ctx.clinicId }, include: { payments: true } });
  if (!inv) throw new NotFoundError("Factura");
  if (inv.status !== "ISSUED") throw new BusinessError("Solo se cobran facturas emitidas y pendientes");
  const paid = inv.payments.reduce((s, p) => s + p.amountRappen, 0) + amountRappen;
  if (paid > inv.totalRappen) throw new BusinessError("El cobro supera el total pendiente");
  await db.$transaction(async (tx) => {
    await tx.payment.create({ data: { invoiceId, method, amountRappen, userId: ctx.userId } });
    if (paid === inv.totalRappen) await tx.invoice.update({ where: { id: invoiceId }, data: { status: "PAID" } });
    await audit(ctx, "invoice.payment", "Invoice", invoiceId, { method, amountRappen }, tx);
  });
}

/** Una factura emitida nunca se borra: se anula y queda en el registro. */
export async function cancelInvoice(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, "billing.edit");
  const inv = await db.invoice.findFirst({ where: { id, clinicId: ctx.clinicId }, include: { payments: true } });
  if (!inv) throw new NotFoundError("Factura");
  if (inv.status === "CANCELLED") return;
  if (inv.payments.length) throw new BusinessError("Tiene cobros registrados: haz primero el abono");
  if (!reason.trim()) throw new BusinessError("Indica el motivo de la anulación");
  await db.invoice.update({ where: { id }, data: { status: "CANCELLED", cancelReason: encryptOpt(reason.trim()) } });
  await audit(ctx, "invoice.cancel", "Invoice", id, { hasReason: true });
}

/** Cierre de caja del día: cobros por método. */
export async function dailyCash(ctx: Ctx, day: Date) {
  assertCan(ctx, "billing.view");
  const from = new Date(day); from.setHours(0, 0, 0, 0);
  const to = new Date(from); to.setDate(to.getDate() + 1);
  const payments = await db.payment.findMany({
    where: { receivedAt: { gte: from, lt: to }, invoice: { clinicId: ctx.clinicId } },
  });
  const byMethod: Record<string, number> = {};
  for (const p of payments) byMethod[p.method] = (byMethod[p.method] ?? 0) + p.amountRappen;
  return { byMethod, total: payments.reduce((s, p) => s + p.amountRappen, 0), count: payments.length };
}

/** Para el fin de conservación: pacientes con una factura creada o emitida, o un pago recibido, desde `since`. */
export async function patientsWithActivitySince(clinicId: string, since: Date): Promise<string[]> {
  const rows = await db.invoice.findMany({
    where: { clinicId, OR: [{ createdAt: { gte: since } }, { issuedAt: { gte: since } }, { payments: { some: { receivedAt: { gte: since } } } }] },
    select: { patientId: true },
    distinct: ["patientId"],
  });
  return rows.map((r) => r.patientId);
}

/** Caja, nº de asegurado y AVS de la ficha en el momento de emitir, cifrados para guardarlos en la factura. */
async function billedInsuranceCopy(tx: Tx, patientId: string) {
  const p = await insuranceForInvoice(patientId, tx);
  return { billedInsurer: encryptOpt(p.insurer), billedInsuranceNumber: encryptOpt(p.insuranceNumber), billedAhvNumber: encryptOpt(p.ahvNumber) };
}

/** Lo que recibe el conector: los datos de seguro de la FACTURA, no los actuales de la ficha. */
function billedPatient<T extends { patient: Patient; billedInsurer: string | null; billedInsuranceNumber: string | null; billedAhvNumber: string | null }>(full: T): Patient {
  return { ...full.patient, basicInsurance: true, insurer: decryptOpt(full.billedInsurer), insuranceNumber: full.billedInsuranceNumber, ahvNumber: full.billedAhvNumber };
}
