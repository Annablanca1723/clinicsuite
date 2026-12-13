// Fichas repetidas, fechas imposibles y citas a deshoras (ronda de 117 pruebas: 17, 18, 19, 55, 56).
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { randomUUID } from "node:crypto";
import { runOnce } from "@/lib/actions";
import { db } from "@/lib/db";
import { createPatient, DuplicatePatientError, updatePatient } from "@/modules/patients";
import { checkAppointmentTime, createAppointment } from "@/modules/scheduling";
import { zurichDateTime, zurichMinutes } from "@/lib/format";
import { makeClinic } from "./helpers";

describe("fichas repetidas (17)", () => {
  it("mismo nombre y fecha: avisa en vez de duplicar, también con otras mayúsculas o sin acentos", async () => {
    const c = await makeClinic();
    await createPatient(c.ctx.RECEPTION, { firstName: "Jürg", lastName: "Müller", birthDate: "1980-04-02" });
    for (const [firstName, lastName] of [["Jürg", "Müller"], ["jurg", "MULLER"], [" Jürg ", "Müller "]]) {
      await expect(createPatient(c.ctx.RECEPTION, { firstName, lastName, birthDate: "1980-04-02" })).rejects.toBeInstanceOf(DuplicatePatientError);
    }
    // Sin fecha en la nueva: también puede ser la misma persona.
    await expect(createPatient(c.ctx.RECEPTION, { firstName: "Jürg", lastName: "Müller" })).rejects.toThrow(/Ya hay una ficha con el mismo nombre/);
    expect(await db.patient.count({ where: { clinicId: c.clinic.id, lastName: { in: ["Müller", "MULLER", "Müller "] } } })).toBe(1);
  });

  it("otra fecha de nacimiento = otra persona; y «Es otra persona» deja crearla", async () => {
    const c = await makeClinic();
    await createPatient(c.ctx.RECEPTION, { firstName: "Anna", lastName: "Meier", birthDate: "1990-01-01" });
    await createPatient(c.ctx.RECEPTION, { firstName: "Anna", lastName: "Meier", birthDate: "1991-01-01" });
    await createPatient(c.ctx.RECEPTION, { firstName: "Anna", lastName: "Meier", birthDate: "1990-01-01" }, { allowDuplicate: true });
    expect(await db.patient.count({ where: { clinicId: c.clinic.id, firstName: "Anna", lastName: "Meier" } })).toBe(3);
  });

  it("revisión PR 25: el aviso vuelve a la página SIN nombre ni fecha de nacimiento en la dirección", async () => {
    const c = await makeClinic();
    await createPatient(c.ctx.RECEPTION, { firstName: "Jürg", lastName: "Müller", birthDate: "1980-04-02" });
    const form = new FormData();
    form.set("_once", randomUUID());
    let url = "";
    try {
      await runOnce(form, c.ctx.RECEPTION, "/pacientes", () => createPatient(c.ctx.RECEPTION, { firstName: "Jürg", lastName: "Müller", birthDate: "1980-04-02" }));
    } catch (e) {
      url = ((e as { digest?: string }).digest ?? "").split(";")[2] ?? "";
    }
    const shown = decodeURIComponent(url.replace(/\+/g, " "));
    expect(shown).toMatch(/error=Ya hay una ficha con el mismo nombre/);
    for (const leak of ["Jürg", "Müller", "Jurg", "Muller", "1980", "02.04", "2.4."]) expect(shown).not.toContain(leak);
  });

  it("revisión PR 25: «Es otra persona» queda en el registro, con la ficha parecida (solo ids)", async () => {
    const c = await makeClinic();
    const first = await createPatient(c.ctx.RECEPTION, { firstName: "Nina", lastName: "Graf", birthDate: "1975-03-03" });
    const second = await createPatient(c.ctx.RECEPTION, { firstName: "Nina", lastName: "Graf", birthDate: "1975-03-03" }, { allowDuplicate: true });
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "patient.create", entityId: second.id } });
    expect(log.userId).toBe(c.users.RECEPTION.id);
    expect(log.detail).toEqual({ allowDuplicate: true, similarTo: first.id });
    expect(JSON.stringify(log.detail)).not.toMatch(/Nina|Graf|1975/);
    // Sin ficha parecida, la casilla no deja rastro falso.
    const third = await createPatient(c.ctx.RECEPTION, { firstName: "Otra", lastName: "Persona" }, { allowDuplicate: true });
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "patient.create", entityId: third.id } })).detail).toBeNull();
  });

  it("solo dentro de la misma clínica", async () => {
    const a = await makeClinic(), b = await makeClinic();
    await createPatient(a.ctx.RECEPTION, { firstName: "Lea", lastName: "Keller", birthDate: "2000-05-05" });
    await expect(createPatient(b.ctx.RECEPTION, { firstName: "Lea", lastName: "Keller", birthDate: "2000-05-05" })).resolves.toBeTruthy();
  });
});

describe("datos imposibles (18, 19)", () => {
  it("nacimiento en el futuro o antes de 1900: no", async () => {
    const c = await makeClinic();
    await expect(createPatient(c.ctx.RECEPTION, { firstName: "Futura", lastName: "Fecha", birthDate: "2031-05-05" })).rejects.toThrow(/futura/);
    await expect(createPatient(c.ctx.RECEPTION, { firstName: "Vieja", lastName: "Fecha", birthDate: "1850-05-05" })).rejects.toThrow(/1900/);
    await expect(updatePatient(c.ctx.RECEPTION, c.patient.id, { firstName: "Laura", lastName: "Meier", birthDate: "2031-05-05" })).rejects.toThrow(/futura/);
  });

  it("teléfono con letras o demasiado corto: no; con +, espacios, barras o puntos: sí", async () => {
    const c = await makeClinic();
    await expect(createPatient(c.ctx.RECEPTION, { firstName: "Tel", lastName: "Letras", phone: "llamar a su madre" })).rejects.toThrow(/teléfono/);
    await expect(createPatient(c.ctx.RECEPTION, { firstName: "Tel", lastName: "Corto", phone: "123" })).rejects.toThrow(/teléfono/);
    await createPatient(c.ctx.RECEPTION, { firstName: "Tel", lastName: "Bueno", phone: "+41 (0)79 123.45/67" });
  });
});

describe("citas a deshoras o en días pasados (55, 56)", () => {
  const now = new Date("2026-12-14T08:00:00Z"); // lunes 14/12, 09:00 en Zúrich
  const at = (day: string, time: string) => zurichDateTime(day, time)!;
  const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

  it("hora suiza siempre, aunque el servidor esté en otra zona; también en horario de verano", () => {
    expect(at("2026-12-14", "09:00").toISOString()).toBe("2026-12-14T08:00:00.000Z");
    expect(at("2026-07-14", "09:00").toISOString()).toBe("2026-07-14T07:00:00.000Z");
    expect(at("2026-03-29", "09:00").toISOString()).toBe("2026-03-29T07:00:00.000Z"); // día del cambio de hora
    expect(zurichMinutes(at("2026-10-25", "21:30"))).toBe(21 * 60 + 30);
    expect(zurichDateTime("2026-02-31", "09:00")).toBeNull();
    expect(zurichDateTime("2026-12-14", "25:00")).toBeNull();
  });

  it("de madrugada o terminando después de las 22:00: no", () => {
    expect(() => checkAppointmentTime(at("2026-12-15", "03:00"), min(at("2026-12-15", "03:00"), 60), {}, now)).toThrow(/06:00/);
    expect(() => checkAppointmentTime(at("2026-12-15", "05:55"), min(at("2026-12-15", "05:55"), 30), {}, now)).toThrow(/06:00/);
    expect(() => checkAppointmentTime(at("2026-12-15", "21:30"), min(at("2026-12-15", "21:30"), 60), {}, now)).toThrow(/22:00/);
    expect(() => checkAppointmentTime(at("2026-12-15", "06:00"), min(at("2026-12-15", "06:00"), 60), {}, now)).not.toThrow();
    expect(() => checkAppointmentTime(at("2026-12-15", "21:00"), min(at("2026-12-15", "21:00"), 60), {}, now)).not.toThrow();
  });

  it("día pasado: solo marcando «Es una cita ya hecha», y nunca de hace más de un año; hoy a primera hora, sí", () => {
    const past = at("2026-12-12", "10:00");
    expect(() => checkAppointmentTime(past, min(past, 30), {}, now)).toThrow(/día pasado/);
    expect(() => checkAppointmentTime(past, min(past, 30), { backdated: true }, now)).not.toThrow();
    const old = at("2025-11-01", "10:00");
    expect(() => checkAppointmentTime(old, min(old, 30), { backdated: true }, now)).toThrow(/más de un año/);
    const earlierToday = at("2026-12-14", "07:00"); // ya pasó, pero es hoy: se puede apuntar sin marcar nada
    expect(() => checkAppointmentTime(earlierToday, min(earlierToday, 30), {}, now)).not.toThrow();
  });

  it("a más de dos años vista: revisa la fecha", () => {
    const far = at("2029-06-01", "10:00");
    expect(() => checkAppointmentTime(far, min(far, 30), {}, now)).toThrow(/dos años/);
  });

  it("de punta a punta: createAppointment no guarda la cita de las 03:00 ni la de ayer sin marcar", async () => {
    const c = await makeClinic();
    const tomorrow = new Date(Date.now() + 86400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });
    const yesterday = new Date(Date.now() - 86400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });
    const base = { patientId: c.patient.id, practitionerId: c.users.THERAPIST.id, serviceId: c.services.facial.id };
    await expect(createAppointment(c.ctx.RECEPTION, { ...base, startsAt: at(tomorrow, "03:00") })).rejects.toThrow(/06:00/);
    await expect(createAppointment(c.ctx.RECEPTION, { ...base, startsAt: at(yesterday, "10:00") })).rejects.toThrow(/día pasado/);
    expect(await db.appointment.count({ where: { clinicId: c.clinic.id } })).toBe(0);
    await createAppointment(c.ctx.RECEPTION, { ...base, startsAt: at(yesterday, "10:00"), backdated: true });
    const log = await db.auditLog.findFirstOrThrow({ where: { clinicId: c.clinic.id, action: "appointment.create" } });
    expect(log.detail).toMatchObject({ backdated: true });
  });
});
