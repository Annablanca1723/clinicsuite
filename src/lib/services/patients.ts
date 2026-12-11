import { z } from "zod";
import { db } from "../db";
import { audit } from "../audit";
import { decrypt, decryptOpt, encrypt, encryptOpt } from "../crypto";
import { assertCan, can } from "../rbac";
import { NotFoundError } from "../errors";
import type { Ctx } from "../context";

export const patientInput = z.object({
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  birthDate: z.coerce.date().optional().nullable(),
  sex: z.string().optional().nullable(),
  phone: z.string().trim().optional().nullable(),
  email: z.string().trim().email().optional().nullable().or(z.literal("").transform(() => null)),
  address: z.string().optional().nullable(),
  insurer: z.string().optional().nullable(),
  insuranceNumber: z.string().optional().nullable(),
  ahvNumber: z.string().optional().nullable(),
  alerts: z.string().optional().nullable(),
  marketingConsent: z.boolean().default(false),
  photoConsent: z.boolean().default(false),
});
export type PatientInput = z.input<typeof patientInput>;

export async function listPatients(ctx: Ctx, q = "") {
  assertCan(ctx.role, "patient.view");
  const term = q.trim();
  return db.patient.findMany({
    where: {
      clinicId: ctx.clinicId,
      ...(term && {
        OR: [
          { lastName: { contains: term, mode: "insensitive" } },
          { firstName: { contains: term, mode: "insensitive" } },
          { phone: { contains: term } },
          { email: { contains: term, mode: "insensitive" } },
        ],
      }),
    },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
    take: 100,
    select: { id: true, firstName: true, lastName: true, birthDate: true, phone: true, email: true },
  });
}

export async function getPatient(ctx: Ctx, id: string) {
  assertCan(ctx.role, "patient.view");
  const p = await db.patient.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!p) throw new NotFoundError("Paciente");
  await audit(ctx, "patient.view", "Patient", id);
  const clinical = can(ctx.role, "clinical.view");
  return {
    ...p,
    insuranceNumber: decryptOpt(p.insuranceNumber),
    ahvNumber: decryptOpt(p.ahvNumber),
    // Las alertas médicas solo las ve personal clínico; el resto ve que existen.
    alerts: clinical ? decryptOpt(p.alerts) : null,
    hasAlerts: Boolean(p.alerts),
  };
}

function toData(input: PatientInput) {
  const d = patientInput.parse(input);
  return {
    ...d,
    insuranceNumber: encryptOpt(d.insuranceNumber),
    ahvNumber: encryptOpt(d.ahvNumber),
    alerts: encryptOpt(d.alerts),
  };
}

export async function createPatient(ctx: Ctx, input: PatientInput) {
  assertCan(ctx.role, "patient.edit");
  const p = await db.patient.create({ data: { ...toData(input), clinicId: ctx.clinicId } });
  await audit(ctx, "patient.create", "Patient", p.id);
  return p;
}

export async function updatePatient(ctx: Ctx, id: string, input: PatientInput) {
  assertCan(ctx.role, "patient.edit");
  const existing = await db.patient.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!existing) throw new NotFoundError("Paciente");
  const data = toData(input);
  // Quien no ve alertas médicas no puede borrarlas sin querer al guardar el formulario.
  if (!can(ctx.role, "clinical.edit")) data.alerts = existing.alerts;
  const p = await db.patient.update({ where: { id }, data });
  await audit(ctx, "patient.update", "Patient", id, { fields: Object.keys(input) });
  return p;
}

// ---------- Anamnesis con versiones ----------

export async function addAnamnesis(ctx: Ctx, patientId: string, answers: Record<string, unknown>) {
  assertCan(ctx.role, "clinical.edit");
  await getPatientRow(ctx, patientId);
  const last = await db.anamnesis.findFirst({ where: { patientId }, orderBy: { version: "desc" } });
  const a = await db.anamnesis.create({
    data: { patientId, version: (last?.version ?? 0) + 1, data: encrypt(JSON.stringify(answers)), createdById: ctx.userId },
  });
  await audit(ctx, "anamnesis.create", "Anamnesis", a.id, { patientId, version: a.version });
  return a;
}

export async function listAnamneses(ctx: Ctx, patientId: string) {
  assertCan(ctx.role, "clinical.view");
  await getPatientRow(ctx, patientId);
  const rows = await db.anamnesis.findMany({ where: { patientId }, orderBy: { version: "desc" } });
  return rows.map((r) => ({ ...r, data: JSON.parse(decrypt(r.data)) as Record<string, unknown> }));
}

/** Derecho de acceso (nLPD art. 25): exporta todos los datos de un paciente. */
export async function exportPatientData(ctx: Ctx, patientId: string) {
  assertCan(ctx.role, "clinical.view");
  const patient = await getPatient(ctx, patientId);
  const [anamneses, consents, notes, injections, appointments, invoices] = await Promise.all([
    listAnamneses(ctx, patientId),
    db.consent.findMany({ where: { patientId }, select: { templateId: true, textSnapshot: true, signedByName: true, signedAt: true, revokedAt: true } }),
    db.clinicalNote.findMany({ where: { patientId } }),
    db.injectionRecord.findMany({ where: { patientId }, include: { lot: { include: { product: true } } } }),
    db.appointment.findMany({ where: { patientId }, include: { service: true } }),
    db.invoice.findMany({ where: { patientId }, include: { lines: true, payments: true } }),
  ]);
  await audit(ctx, "patient.export", "Patient", patientId);
  return {
    exportedAt: new Date().toISOString(),
    patient,
    anamneses,
    consents,
    notes: notes.map((n) => ({ ...n, body: decrypt(n.body) })),
    injections: injections.map((i) => ({
      date: i.createdAt, product: i.lot.product.name, lot: i.lot.lotNumber, zone: i.zone, quantity: i.quantity.toString(),
    })),
    appointments: appointments.map((a) => ({ startsAt: a.startsAt, service: a.service.name, status: a.status })),
    invoices,
  };
}

export async function getPatientRow(ctx: Ctx, patientId: string) {
  const p = await db.patient.findFirst({ where: { id: patientId, clinicId: ctx.clinicId } });
  if (!p) throw new NotFoundError("Paciente");
  return p;
}
