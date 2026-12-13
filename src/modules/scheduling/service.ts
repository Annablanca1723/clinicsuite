import { z } from "zod";
import type { AppointmentStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { assertCan, physicianFlag } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { publish } from "@/lib/events";
import { decryptOpt, encryptOpt } from "@/lib/crypto";
import type { Ctx } from "@/lib/context";
import { assertPatient } from "@/modules/patients";
import { violatedConstraint } from "@/lib/db-errors";
import { zurichDayStart, zurichMinutes } from "@/lib/format";

export const appointmentInput = z.object({
  patientId: z.string().min(1),
  practitionerId: z.string().min(1),
  serviceId: z.string().min(1),
  roomId: z.string().optional().nullable(),
  startsAt: z.coerce.date(),
  notes: z.string().optional().nullable(),
  /** Se registra a sabiendas una cita de un día pasado (p. ej. para facturar un tratamiento ya hecho). */
  backdated: z.boolean().optional(),
});

/** Horario en el que se pueden dar citas (hora suiza), mientras no haya horarios por clínica en Ajustes. */
export const AGENDA_OPENS_MIN = 6 * 60;
export const AGENDA_CLOSES_MIN = 22 * 60;
const MAX_AHEAD_MS = 2 * 366 * 86400_000;
const MAX_BACKDATED_MS = 366 * 86400_000;

/**
 * Fechas imposibles o casi seguro equivocadas (ronda de 117 pruebas, 55 y 56): de madrugada, en un día pasado sin
 * decirlo, o a años vista. El día y la hora son siempre los de Zúrich, no los del servidor.
 */
export function checkAppointmentTime(startsAt: Date, endsAt: Date, opts: { backdated?: boolean } = {}, now = new Date()) {
  if (Number.isNaN(startsAt.getTime())) throw new BusinessError("Fecha u hora de la cita no válida");
  const from = zurichMinutes(startsAt);
  const minutes = (endsAt.getTime() - startsAt.getTime()) / 60_000;
  if (from < AGENDA_OPENS_MIN || from + minutes > AGENDA_CLOSES_MIN) {
    throw new BusinessError("La cita tiene que empezar a partir de las 06:00 y terminar como muy tarde a las 22:00 (hora suiza)");
  }
  const today = todayStart(now);
  if (startsAt < today) {
    if (!opts.backdated) throw new BusinessError("Esa cita es de un día pasado. Si es un tratamiento ya hecho que quieres registrar, marca «Es una cita ya hecha»");
    if (now.getTime() - startsAt.getTime() > MAX_BACKDATED_MS) throw new BusinessError("No se registran citas de hace más de un año");
  }
  if (startsAt.getTime() - now.getTime() > MAX_AHEAD_MS) throw new BusinessError("La cita es a más de dos años vista: revisa la fecha");
}

/** 00:00 de hoy en Zúrich. */
const todayStart = (now: Date) => zurichDayStart(now.toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" }));

const ACTIVE: AppointmentStatus[] = ["BOOKED", "CONFIRMED", "ARRIVED", "DONE"];

/** Restricciones EXCLUDE de la agenda (migración «concurrencia») y su mensaje. */
const OVERLAP_MESSAGES: Record<string, string> = {
  Appointment_no_overlap_practitioner: "El profesional ya tiene una cita a esa hora",
  Appointment_no_overlap_room: "La sala está ocupada a esa hora",
  Appointment_no_overlap_patient: "Esta persona ya tiene otra cita a esa hora",
  Appointment_day_locked_by_records:
    "Esta cita ya tiene registros clínicos o factura: no se puede pasar a otro día. Ciérrala y reserva una cita nueva",
};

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

  // Un tratamiento médico solo lo puede hacer un médico (rol médico o dirección, con el GLN comprobado).
  const isPhysician = (practitioner.role === "DOCTOR" || practitioner.role === "OWNER") && physicianFlag(practitioner);
  if (service.requiresDoctor && !isPhysician) {
    throw new BusinessError(`«${service.name}» requiere un médico`);
  }

  const { backdated, ...fields } = d;
  const startsAt = d.startsAt;
  const endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);
  checkAppointmentTime(startsAt, endsAt, { backdated });
  // Las reservas de una misma clínica se hacen de una en una (cerrojo de transacción por clínica): así el
  // aviso sale con el motivo exacto y dos reservas a la vez no se bloquean entre sí (sin el cerrojo,
  // las reglas de profesional y de sala se comprueban en distinto orden y PostgreSQL aborta una por
  // «deadlock»). Quien decide en última instancia es la base de datos (EXCLUDE), también fuera de aquí.
  let a;
  try {
    a = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"agenda:" + ctx.clinicId}, 0))`;
      const clash = await tx.appointment.findFirst({
        where: {
          clinicId: ctx.clinicId,
          status: { in: ACTIVE },
          startsAt: { lt: endsAt },
          endsAt: { gt: startsAt },
          OR: [{ practitionerId: d.practitionerId }, { patientId: d.patientId }, ...(d.roomId ? [{ roomId: d.roomId }] : [])],
        },
      });
      if (clash) {
        throw new BusinessError(
          clash.practitionerId === d.practitionerId ? OVERLAP_MESSAGES.Appointment_no_overlap_practitioner
            : clash.patientId === d.patientId ? OVERLAP_MESSAGES.Appointment_no_overlap_patient
            : OVERLAP_MESSAGES.Appointment_no_overlap_room,
        );
      }
      return tx.appointment.create({
        data: { ...fields, notes: encryptOpt(d.notes?.trim() || null), roomId: d.roomId || null, clinicId: ctx.clinicId, startsAt, endsAt },
      });
    });
  } catch (e) {
    throw overlapError(e);
  }
  await audit(ctx, "appointment.create", "Appointment", a.id, backdated && startsAt < todayStart(new Date()) ? { backdated: true } : undefined);
  return a;
}

/**
 * Mover una cita (ronda de 117 pruebas, 64): otra hora, otro día, otro profesional u otra sala, sin anularla y
 * crear otra. Solo citas reservadas o confirmadas y nunca a un día pasado. Las mismas reglas que al reservar:
 * horario, médico si el servicio lo pide, sin solapes (cerrojo por clínica + EXCLUDE en la base). Si otra
 * persona cambió la cita mientras tanto (versión distinta), no se pisa.
 */
export async function moveAppointment(
  ctx: Ctx,
  id: string,
  input: { startsAt: Date; practitionerId?: string | null; roomId?: string | null; expectedVersion?: number | null },
) {
  assertCan(ctx, "agenda.edit");
  const a = await db.appointment.findFirst({ where: { id, clinicId: ctx.clinicId }, include: { service: true } });
  if (!a) throw new NotFoundError("Cita");
  if (a.status !== "BOOKED" && a.status !== "CONFIRMED") throw new BusinessError("Solo se mueven citas reservadas o confirmadas");
  if (input.expectedVersion != null && input.expectedVersion !== a.version) throw new BusinessError("Otra persona ha cambiado esta cita a la vez: revisa la agenda");
  const practitionerId = input.practitionerId || a.practitionerId;
  const roomId = input.roomId === undefined ? a.roomId : input.roomId || null;
  const [practitioner, room] = await Promise.all([
    db.user.findFirst({ where: { id: practitionerId, clinicId: ctx.clinicId, active: true } }),
    roomId ? db.room.findFirst({ where: { id: roomId, clinicId: ctx.clinicId } }) : null,
  ]);
  if (!practitioner) throw new NotFoundError("Profesional");
  if (roomId && !room) throw new NotFoundError("Sala");
  const isPhysician = (practitioner.role === "DOCTOR" || practitioner.role === "OWNER") && physicianFlag(practitioner);
  if (a.service.requiresDoctor && !isPhysician) throw new BusinessError(`«${a.service.name}» requiere un médico`);
  const startsAt = input.startsAt;
  // La duración es la de la cita (no la actual del servicio, que puede haber cambiado).
  const endsAt = new Date(startsAt.getTime() + (a.endsAt.getTime() - a.startsAt.getTime()));
  // Mover a un día pasado no tiene sentido: una cita ya hecha se registra como tal, no se mueve.
  checkAppointmentTime(startsAt, endsAt);
  if (startsAt.getTime() === a.startsAt.getTime() && practitionerId === a.practitionerId && roomId === a.roomId) {
    throw new BusinessError("La cita ya está a esa hora, con ese profesional y en esa sala");
  }
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"agenda:" + ctx.clinicId}, 0))`;
      const clash = await tx.appointment.findFirst({
        where: {
          clinicId: ctx.clinicId, id: { not: id }, status: { in: ACTIVE }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt },
          OR: [{ practitionerId }, { patientId: a.patientId }, ...(roomId ? [{ roomId }] : [])],
        },
      });
      if (clash) {
        throw new BusinessError(
          clash.practitionerId === practitionerId ? OVERLAP_MESSAGES.Appointment_no_overlap_practitioner
            : clash.patientId === a.patientId ? OVERLAP_MESSAGES.Appointment_no_overlap_patient
            : OVERLAP_MESSAGES.Appointment_no_overlap_room,
        );
      }
      // Solo si sigue como se leyó (estado y versión): si alguien la anuló o movió a la vez, no se pisa.
      const { count } = await tx.appointment.updateMany({
        where: { id, clinicId: ctx.clinicId, version: a.version, status: { in: ["BOOKED", "CONFIRMED"] } },
        // Una cita confirmada que cambia de hora vuelve a «reservada»: la paciente confirmó otra hora
        // (los recordatorios tendrán que pedir confirmación de nuevo).
        data: { startsAt, endsAt, practitionerId, roomId, ...(startsAt.getTime() !== a.startsAt.getTime() && { status: "BOOKED" }) },
      });
      if (count === 0) throw new BusinessError("Otra persona ha cambiado esta cita a la vez: revisa la agenda");
      await audit(ctx, "appointment.move", "Appointment", id, {
        from: a.startsAt.toISOString(), to: startsAt.toISOString(),
        ...(a.status === "CONFIRMED" && startsAt.getTime() !== a.startsAt.getTime() && { unconfirmed: true }),
        ...(practitionerId !== a.practitionerId && { fromPractitionerId: a.practitionerId, toPractitionerId: practitionerId }),
        ...(roomId !== a.roomId && { fromRoomId: a.roomId, toRoomId: roomId }),
      }, tx);
    });
  } catch (e) {
    throw overlapError(e);
  }
  return db.appointment.findUniqueOrThrow({ where: { id } });
}

/** Traduce una regla de la agenda incumplida (EXCLUDE) a su aviso; cualquier otro error sigue igual. */
function overlapError(e: unknown): unknown {
  const msg = OVERLAP_MESSAGES[violatedConstraint(e) ?? ""];
  return msg ? new BusinessError(msg) : e;
}

export async function setAppointmentStatus(ctx: Ctx, id: string, status: AppointmentStatus) {
  assertCan(ctx, "agenda.edit");
  if (status === "DONE") throw new BusinessError("Para cerrar una cita usa «Cerrar y facturar»");
  const a = await db.appointment.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!a) throw new NotFoundError("Cita");
  if (a.status === "DONE") throw new BusinessError("Una cita cerrada no se puede reabrir");
  // Solo si sigue en el estado que se leyó: si otra persona la cambió a la vez, no se pisa.
  // Reactivar una cita anulada puede chocar con otra que ya ocupa el hueco: lo dice la base y se avisa.
  const { count } = await db.appointment
    .updateMany({ where: { id, clinicId: ctx.clinicId, status: a.status }, data: { status } })
    .catch((e) => { throw overlapError(e); });
  if (count === 0) throw new BusinessError("Otra persona ha cambiado esta cita a la vez: revisa la agenda");
  await audit(ctx, "appointment.status", "Appointment", id, { from: a.status, to: status });
  return db.appointment.findUniqueOrThrow({ where: { id } });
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
    // Solo una persona la cierra: la segunda (a la vez) ve que ya está cerrada y no publica nada.
    const { count } = await tx.appointment.updateMany({ where: { id, status: { in: ["BOOKED", "CONFIRMED", "ARRIVED"] } }, data: { status: "DONE" } });
    const done = await tx.appointment.findUniqueOrThrow({ where: { id } });
    if (count === 0) {
      if (done.status === "DONE") return done;
      throw new BusinessError("La cita está anulada");
    }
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
