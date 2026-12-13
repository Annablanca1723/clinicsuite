// Mover una cita sin anularla (ronda de 117 pruebas, 64): mismas reglas que al reservar, sin solapes ni pisar
// cambios de otra persona, y con rastro en el registro.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { zurichDateTime } from "@/lib/format";
import { createAppointment, moveAppointment, setAppointmentStatus } from "@/modules/scheduling";
import { createNote } from "@/modules/clinical";
import { makeClinic } from "./helpers";

const at = (day: string, time: string) => zurichDateTime(day, time)!;
const dayPlus = (n: number) => new Date(Date.now() + n * 86400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });

async function setup() {
  const c = await makeClinic();
  const other = await db.patient.create({ data: { clinicId: c.clinic.id, firstName: "Mia", lastName: "Schmid" } });
  const book = (patientId: string, startsAt: Date, practitionerId = c.users.THERAPIST.id, serviceId = c.services.facial.id) =>
    createAppointment(c.ctx.RECEPTION, { patientId, practitionerId, serviceId, startsAt });
  return { c, other, book };
}

describe("mover una cita", () => {
  it("a otra hora y otro día: misma duración, sigue siendo la misma cita, queda en el registro", async () => {
    const { c, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(2), "09:00"));
    const moved = await moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(3), "14:30") });
    expect(moved.id).toBe(a.id);
    expect(moved.startsAt).toEqual(at(dayPlus(3), "14:30"));
    expect(moved.endsAt.getTime() - moved.startsAt.getTime()).toBe(a.endsAt.getTime() - a.startsAt.getTime());
    expect(moved.version).toBeGreaterThan(a.version);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "appointment.move", entityId: a.id } });
    expect(log.detail).toMatchObject({ from: a.startsAt.toISOString(), to: moved.startsAt.toISOString() });
  });

  it("no choca: ni con el profesional, ni con la paciente, ni con la sala; sí puede ocupar su propio hueco", async () => {
    const { c, other, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(2), "09:00"));
    const b = await book(other.id, at(dayPlus(2), "11:00"));
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(2), "11:30") })).rejects.toThrow(/profesional ya tiene/);
    // Su propio hueco, media hora más tarde (se solapa consigo misma): vale.
    await moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(2), "09:30") });
    // Otra cita de la misma paciente, con otro profesional, al hueco de a: la paciente ya tiene cita.
    const a2 = await book(c.patient.id, at(dayPlus(2), "15:00"), c.users.NURSE.id);
    await expect(moveAppointment(c.ctx.RECEPTION, a2.id, { startsAt: at(dayPlus(2), "09:30") })).rejects.toThrow(/ya tiene otra cita/);
    expect(b.patientId).not.toBe(a.patientId);
    // Sala ocupada.
    const r = await createAppointment(c.ctx.RECEPTION, { patientId: other.id, practitionerId: c.users.NURSE.id, serviceId: c.services.facial.id, roomId: c.room.id, startsAt: at(dayPlus(4), "10:00") });
    expect(r.roomId).toBe(c.room.id);
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(4), "10:00"), roomId: c.room.id })).rejects.toThrow(/sala está ocupada/);
  });

  it("mismas reglas que al reservar: horario, día pasado, servicio médico solo con médico", async () => {
    const { c, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(2), "09:00"));
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(2), "05:00") })).rejects.toThrow(/06:00/);
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(-1), "10:00") })).rejects.toThrow(/día pasado/);
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: a.startsAt })).rejects.toThrow(/ya está a esa hora/);
    const botox = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.botox.id, startsAt: at(dayPlus(5), "09:00") });
    await expect(moveAppointment(c.ctx.RECEPTION, botox.id, { startsAt: at(dayPlus(5), "10:00"), practitionerId: c.users.NURSE.id })).rejects.toThrow(/requiere un médico/);
  });

  it("solo reservadas o confirmadas; otra clínica no la ve; sin permiso de agenda, nada", async () => {
    const { c, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(2), "09:00"));
    await setAppointmentStatus(c.ctx.RECEPTION, a.id, "CANCELLED");
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(3), "09:00") })).rejects.toThrow(/reservadas o confirmadas/);
    const b = await book(c.patient.id, at(dayPlus(6), "09:00"));
    const d = await makeClinic();
    await expect(moveAppointment(d.ctx.RECEPTION, b.id, { startsAt: at(dayPlus(3), "09:00") })).rejects.toThrow(/no encontrad/i);
    await expect(moveAppointment(c.ctx.RECEPTION, b.id, { startsAt: at(dayPlus(3), "09:00"), practitionerId: d.users.NURSE.id })).rejects.toThrow(/no encontrad/i);
  });

  it("si otra persona la cambió (versión leída antigua), no se pisa", async () => {
    const { c, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(2), "09:00"));
    await moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(2), "10:00"), expectedVersion: a.version });
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(2), "12:00"), expectedVersion: a.version })).rejects.toThrow(/Otra persona/);
  });

  it("20 movimientos a la vez de dos citas al mismo hueco: como mucho una lo ocupa", async () => {
    const { c, other, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(2), "09:00"));
    const b = await book(other.id, at(dayPlus(2), "12:00"));
    const target = at(dayPlus(3), "15:00");
    await Promise.allSettled(Array.from({ length: 20 }, (_, i) => moveAppointment(c.ctx.RECEPTION, i % 2 ? a.id : b.id, { startsAt: target })));
    const there = await db.appointment.count({ where: { clinicId: c.clinic.id, startsAt: target } });
    expect(there).toBe(1);
  });

  it("revisión B1: con registros clínicos no cambia de día (ni por la base); de hora el mismo día, sí", async () => {
    const { c, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(1), "10:00"));
    await createNote(c.ctx.DOCTOR, c.patient.id, "Valoración previa", a.id);
    // Llega tarde: misma prestación, mismo día → vale.
    await moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(1), "11:00") });
    // A otro día → no, con el aviso.
    await expect(moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(8), "11:00") }))
      .rejects.toThrow(/registros clínicos o factura: no se puede pasar a otro día/);
    // Tampoco escribiendo directamente en la base.
    await expect(db.$executeRaw`UPDATE "Appointment" SET "startsAt" = "startsAt" + interval '7 days', "endsAt" = "endsAt" + interval '7 days' WHERE id = ${a.id}`)
      .rejects.toThrow(/Appointment_day_locked_by_records/);
    // Ni a las 00:30 del día siguiente (cuenta el día en hora de Zúrich, no en UTC).
    await expect(db.$executeRaw`UPDATE "Appointment" SET "startsAt" = ${at(dayPlus(2), "00:30")}, "endsAt" = ${at(dayPlus(2), "01:00")} WHERE id = ${a.id}`)
      .rejects.toThrow(/Appointment_day_locked_by_records/);
    const still = await db.appointment.findUniqueOrThrow({ where: { id: a.id } });
    expect(still.startsAt).toEqual(at(dayPlus(1), "11:00"));
    // Sin registros, a otro día sí.
    const b = await book(c.patient.id, at(dayPlus(3), "10:00"));
    await moveAppointment(c.ctx.RECEPTION, b.id, { startsAt: at(dayPlus(9), "10:00") });
  });

  it("una cita confirmada que cambia de hora vuelve a «reservada»; si solo cambia la sala, sigue confirmada", async () => {
    const { c, book } = await setup();
    const a = await book(c.patient.id, at(dayPlus(2), "09:00"));
    await setAppointmentStatus(c.ctx.RECEPTION, a.id, "CONFIRMED");
    const sameTime = await moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: a.startsAt, roomId: c.room.id });
    expect(sameTime.status).toBe("CONFIRMED");
    const moved = await moveAppointment(c.ctx.RECEPTION, a.id, { startsAt: at(dayPlus(2), "10:00") });
    expect(moved.status).toBe("BOOKED");
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "appointment.move", entityId: a.id }, orderBy: { createdAt: "desc" } });
    expect(log.detail).toMatchObject({ unconfirmed: true });
  });
});
