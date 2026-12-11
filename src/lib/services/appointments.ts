import { z } from "zod";
import type { AppointmentStatus } from "@prisma/client";
import { db } from "../db";
import { audit } from "../audit";
import { assertCan } from "../rbac";
import { BusinessError, NotFoundError } from "../errors";
import type { Ctx } from "../context";
import { getPatientRow } from "./patients";
import { invoiceTotals } from "../money";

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
  assertCan(ctx.role, "agenda.view");
  return db.appointment.findMany({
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
}

export async function createAppointment(ctx: Ctx, input: z.input<typeof appointmentInput>) {
  assertCan(ctx.role, "agenda.edit");
  const d = appointmentInput.parse(input);
  await getPatientRow(ctx, d.patientId);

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
  const overlap = {
    clinicId: ctx.clinicId,
    status: { in: ACTIVE },
    startsAt: { lt: endsAt },
    endsAt: { gt: startsAt },
  };
  const clash = await db.appointment.findFirst({
    where: { ...overlap, OR: [{ practitionerId: d.practitionerId }, ...(d.roomId ? [{ roomId: d.roomId }] : [])] },
  });
  if (clash) {
    throw new BusinessError(
      clash.practitionerId === d.practitionerId ? "El profesional ya tiene una cita a esa hora" : "La sala está ocupada a esa hora",
    );
  }

  const a = await db.appointment.create({
    data: { ...d, roomId: d.roomId || null, clinicId: ctx.clinicId, startsAt, endsAt },
  });
  await audit(ctx, "appointment.create", "Appointment", a.id);
  return a;
}

export async function setAppointmentStatus(ctx: Ctx, id: string, status: AppointmentStatus) {
  assertCan(ctx.role, "agenda.edit");
  const a = await db.appointment.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!a) throw new NotFoundError("Cita");
  if (a.status === "DONE" && status !== "DONE") throw new BusinessError("Una cita cerrada no se puede reabrir");
  const updated = await db.appointment.update({ where: { id }, data: { status } });
  await audit(ctx, "appointment.status", "Appointment", id, { from: a.status, to: status });
  return updated;
}

/**
 * Cerrar la cita: la marca como hecha y prepara la factura en borrador
 * con el servicio. El stock de inyectables ya se descontó al registrarlos.
 */
export async function completeAppointment(ctx: Ctx, id: string) {
  assertCan(ctx.role, "agenda.edit");
  const a = await db.appointment.findFirst({
    where: { id, clinicId: ctx.clinicId },
    include: { service: true, invoice: true },
  });
  if (!a) throw new NotFoundError("Cita");
  if (a.status === "CANCELLED" || a.status === "NO_SHOW") throw new BusinessError("La cita está anulada");

  return db.$transaction(async (tx) => {
    await tx.appointment.update({ where: { id }, data: { status: "DONE" } });
    let invoice = a.invoice;
    if (!invoice) {
      const net = a.service.priceRappen;
      const t = invoiceTotals([{ quantity: 1, unitPriceRappen: net, vatRateBp: a.service.vatRateBp }]);
      invoice = await tx.invoice.create({
        data: {
          clinicId: ctx.clinicId,
          patientId: a.patientId,
          appointmentId: a.id,
          billingType: a.service.billingType,
          subtotalRappen: t.subtotal,
          vatRappen: t.vat,
          totalRappen: t.total,
          lines: {
            create: {
              description: a.service.name,
              quantity: 1,
              unitPriceRappen: net,
              vatRateBp: a.service.vatRateBp,
              tardocCode: a.service.tardocCode,
              lineTotalRappen: net,
            },
          },
        },
      });
    }
    await audit(ctx, "appointment.complete", "Appointment", id, { invoiceId: invoice.id }, tx);
    return invoice;
  });
}
