import { z } from "zod";
import type { AppointmentStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { assertCan } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { publish } from "@/lib/events";
import { decryptOpt, encryptOpt } from "@/lib/crypto";
import type { Ctx } from "@/lib/context";
import { assertPatient } from "@/modules/patients";

export const appointmentInput = z.object({
  patientId: z.string().min(1),
  practitionerId: z.string().min(1),
  serviceId: z.string().min(1),
  roomId: z.string().optional().nullable(),
  startsAt: z.coerce.date(),
  notes: z.string().optional().nullable(),
});

const ACTIVE: AppointmentStatus[] = ["BOOKED", "CONFIRMED", "ARRIVED", "DONE"];

export async function listAppointments(ctx: Ctx, from: Date, to: Date) {
  assertCan(ctx, "agenda.view");
  const rows = await db.appointment.findMany({
    where: { clinicId: ctx.clinicId, startsAt: { gte: from, lt: to } },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true } },
      practitioner: { select: { id: true, name: true } },
      room: { select: { name: true } },
      service: { select: { name: true, durationMin: true } },
      invoice: { select: { id: true, status: true } },
    },
    orderBy: { startsAt: "asc" },
  });
  // Registro de lecturas (OPDo art. 4): qué periodo de agenda se consultó y cuántas citas.
  await audit(ctx, "agenda.view", "Appointment", null, { from: from.toISOString(), to: to.toISOString(), count: rows.length });
  return rows.map((a) => ({ ...a, notes: decryptOpt(a.notes) }));
}

export async function listPatientAppointments(ctx: Ctx, patientId: string) {
  assertCan(ctx, "agenda.view");
  await assertPatient(ctx, patientId);
  const rows = await db.appointment.findMany({
    where: { patientId, clinicId: ctx.clinicId },
    include: { service: { select: { name: true } }, practitioner: { select: { name: true } } },
    orderBy: { startsAt: "desc" },
  });
  await audit(ctx, "appointment.list_patient", "Patient", patientId, { count: rows.length });
  return rows.map((a) => ({ ...a, notes: decryptOpt(a.notes) }));
}

/** Profesionales, servicios y salas activos para el formulario de la agenda. */
export async function listResources(ctx: Ctx) {
  assertCan(ctx, "agenda.view");
  const [practitioners, services, rooms] = await Promise.all([
    db.user.findMany({
      where: { clinicId: ctx.clinicId, active: true, role: { in: ["DOCTOR", "NURSE", "THERAPIST", "OWNER"] } },
      select: { id: true, name: true, role: true, gln: true },
      orderBy: { name: "asc" },
    }),
    db.service.findMany({ where: { clinicId: ctx.clinicId, active: true }, orderBy: { name: "asc" } }),
    db.room.findMany({ where: { clinicId: ctx.clinicId }, orderBy: { name: "asc" } }),
  ]);
  return { practitioners, services, rooms };
}

/** Comprueba que la cita existe, es de esta clínica y de este paciente. Lo usan otros módulos. */
export async function assertAppointment(ctx: Ctx, appointmentId: string, patientId: string) {
  const a = await db.appointment.findFirst({ where: { id: appointmentId, clinicId: ctx.clinicId, patientId } });
  if (!a) throw new NotFoundError("Cita");
}

export async function createAppointment(ctx: Ctx, input: z.input<typeof appointmentInput>) {
  assertCan(ctx, "agenda.edit");
  const d = appointmentInput.parse(input);
  await assertPatient(ctx, d.patientId);

  const [service, practitioner, room] = await Promise.all([
    db.service.findFirst({ where: { id: d.serviceId, clinicId: ctx.clinicId, active: true } }),
    db.user.findFirst({ where: { id: d.practitionerId, clinicId: ctx.clinicId, active: true } }),
    d.roomId ? db.room.findFirst({ where: { id: d.roomId, clinicId: ctx.clinicId } }) : null,
  ]);
  if (!service) throw new NotFoundError("Servicio");
  if (!practitioner) throw new NotFoundError("Profesional");
  if (d.roomId && !room) throw new NotFoundError("Sala");

  // Un tratamiento médico solo lo puede hacer un médico (rol médico, o dirección con GLN).
  const isPhysician = practitioner.role === "DOCTOR" || (practitioner.role === "OWNER" && !!practitioner.gln);
  if (service.requiresDoctor && !isPhysician) {
    throw new BusinessError(`«${service.name}» requiere un médico`);
  }

  const startsAt = d.startsAt;
  const endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);
  const clash = await db.appointment.findFirst({
    where: {
      clinicId: ctx.clinicId,
      status: { in: ACTIVE },
      startsAt: { lt: endsAt },
      endsAt: { gt: startsAt },
      OR: [{ practitionerId: d.practitionerId }, ...(d.roomId ? [{ roomId: d.roomId }] : [])],
    },
  });
  if (clash) {
    throw new BusinessError(
      clash.practitionerId === d.practitionerId ? "El profesional ya tiene una cita a esa hora" : "La sala está ocupada a esa hora",
    );
  }

  const a = await db.appointment.create({
    data: { ...d, notes: encryptOpt(d.notes?.trim() || null), roomId: d.roomId || null, clinicId: ctx.clinicId, startsAt, endsAt },
  });
  await audit(ctx, "appointment.create", "Appointment", a.id);
  return a;
}

export async function setAppointmentStatus(ctx: Ctx, id: string, status: AppointmentStatus) {
  assertCan(ctx, "agenda.edit");
  if (status === "DONE") throw new BusinessError("Para cerrar una cita usa «Cerrar y facturar»");
  const a = await db.appointment.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!a) throw new NotFoundError("Cita");
  if (a.status === "DONE") throw new BusinessError("Una cita cerrada no se puede reabrir");
  const updated = await db.appointment.update({ where: { id }, data: { status } });
  await audit(ctx, "appointment.status", "Appointment", id, { from: a.status, to: status });
  return updated;
}

/**
 * Cerrar la cita. La agenda NO sabe de facturas: publica «appointment.completed»
 * y la caja (u otros módulos en el futuro, como nóminas) reaccionan.
 * Todo ocurre en una transacción: si la caja falla, la cita no queda cerrada.
 */
export async function completeAppointment(ctx: Ctx, id: string) {
  assertCan(ctx, "agenda.edit");
  const a = await db.appointment.findFirst({ where: { id, clinicId: ctx.clinicId }, include: { service: true } });
  if (!a) throw new NotFoundError("Cita");
  if (a.status === "CANCELLED" || a.status === "NO_SHOW") throw new BusinessError("La cita está anulada");
  if (a.status === "DONE") return a;

  return db.$transaction(async (tx) => {
    const done = await tx.appointment.update({ where: { id }, data: { status: "DONE" } });
    await publish(tx, ctx, "appointment.completed", {
      appointmentId: a.id,
      patientId: a.patientId,
      practitionerId: a.practitionerId,
      startsAt: a.startsAt,
      service: {
        name: a.service.name,
        priceRappen: a.service.priceRappen,
        vatRateBp: a.service.vatRateBp,
        vatRule: a.service.vatRule,
        billingType: a.service.billingType,
        tardocCode: a.service.tardocCode,
      },
    });
    await audit(ctx, "appointment.complete", "Appointment", id, undefined, tx);
    return done;
  });
}

/** Para el fin de conservación: pacientes con una cita (en cualquier estado) creada o fechada desde `since`. */
export async function patientsWithActivitySince(clinicId: string, since: Date): Promise<string[]> {
  const rows = await db.appointment.findMany({
    where: { clinicId, OR: [{ startsAt: { gte: since } }, { createdAt: { gte: since } }] },
    select: { patientId: true },
    distinct: ["patientId"],
  });
  return rows.map((r) => r.patientId);
}
