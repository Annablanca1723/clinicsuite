import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { db } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { violatedConstraint } from "@/lib/db-errors";
import { getClinicBilling, updateClinicBilling, STALE_SETTINGS } from "@/lib/clinic";
import { completeAppointment, createAppointment, setAppointmentStatus } from "@/modules/scheduling";
import { addAnamnesis, createPatient, getPatient, listAnamneses, updatePatient, STALE_PATIENT } from "@/modules/patients";
import { adjustLot } from "@/modules/inventory";
import { invoiceForAppointment } from "@/modules/billing";
import { makeClinic } from "../helpers";

/** Auditoría de estabilidad P0-1/P0-2: lo que pasa cuando 20 personas (o 20 pestañas) hacen lo mismo a la vez. */
const N = 20;
// Mañana, a las h:m UTC (en Zúrich, una o dos horas más: siempre dentro del horario de la agenda).
const tomorrow = new Date(Date.now() + 86400_000);
const at = (h: number, m = 0) => new Date(Date.UTC(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth(), tomorrow.getUTCDate(), h, m));

/** Lanza todo a la vez y separa lo que entró de los avisos. Cualquier otro error (un 500) hace fallar la prueba. */
async function race<T>(fns: (() => Promise<T>)[]) {
  const results = await Promise.allSettled(fns.map((f) => f()));
  const ok = results.filter((r): r is PromiseFulfilledResult<Awaited<T>> => r.status === "fulfilled").map((r) => r.value);
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
  for (const e of errors) if (!(e instanceof BusinessError)) throw e;
  return { ok, messages: errors.map((e: BusinessError) => e.message) };
}

async function patients(c: Awaited<ReturnType<typeof makeClinic>>, n: number) {
  return Promise.all(Array.from({ length: n }, (_, i) => createPatient(c.ctx.RECEPTION, { firstName: `P${i}`, lastName: "Concurrencia" })));
}

describe("agenda: dos citas a la misma hora no pueden existir (EXCLUDE en la base)", () => {
  it(`${N} recepciones reservan el mismo hueco del mismo médico: entra una`, async () => {
    const c = await makeClinic();
    const ps = await patients(c, N);
    const { ok, messages } = await race(ps.map((p) => () =>
      createAppointment(c.ctx.RECEPTION, { patientId: p.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(9) })));
    expect(ok.length).toBe(1);
    expect(new Set(messages)).toEqual(new Set(["El profesional ya tiene una cita a esa hora"]));
    expect(await db.appointment.count({ where: { practitionerId: c.users.DOCTOR.id } })).toBe(1);
  });

  it(`${N} reservas que se solapan en parte con la misma sala: entra una`, async () => {
    const c = await makeClinic();
    const ps = await patients(c, N);
    const staff = [c.users.DOCTOR, c.users.NURSE, c.users.THERAPIST, c.users.OWNER];
    const { ok, messages } = await race(ps.map((p, i) => () =>
      createAppointment(c.ctx.RECEPTION, {
        patientId: p.id, practitionerId: staff[i % staff.length].id, serviceId: c.services.facial.id, roomId: c.room.id, startsAt: at(10, i),
      })));
    expect(ok.length).toBe(1);
    expect(messages.every((m) => m === "La sala está ocupada a esa hora" || m === "El profesional ya tiene una cita a esa hora")).toBe(true);
  });

  it(`${N} citas a la vez para la misma persona con profesionales distintos: entra una`, async () => {
    const c = await makeClinic();
    const doctors = await Promise.all(Array.from({ length: N }, (_, i) =>
      db.user.create({ data: { clinicId: c.clinic.id, role: "THERAPIST", name: `T${i}`, email: `t${i}-${c.clinic.id}@test.ch`, passwordHash: "x" } })));
    const { ok, messages } = await race(doctors.map((d) => () =>
      createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: d.id, serviceId: c.services.facial.id, startsAt: at(11) })));
    expect(ok.length).toBe(1);
    expect(new Set(messages)).toEqual(new Set(["Esta persona ya tiene otra cita a esa hora"]));
  });

  it("la base lo impide aunque alguien se salte la aplicación, y el nombre de la regla llega al mensaje", async () => {
    const c = await makeClinic();
    const [p1, p2] = await patients(c, 2);
    const base = { clinicId: c.clinic.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(12), endsAt: at(12, 20) };
    await db.appointment.create({ data: { ...base, patientId: p1.id } });
    const e = await db.appointment.create({ data: { ...base, patientId: p2.id, startsAt: at(12, 10), endsAt: at(12, 30) } }).catch((x) => x);
    expect(violatedConstraint(e)).toBe("Appointment_no_overlap_practitioner");
    // Una cita anulada deja libre el hueco; una que empieza justo al acabar la otra, también.
    await db.appointment.create({ data: { ...base, patientId: p2.id, startsAt: at(12, 20), endsAt: at(12, 40) } });
    const e2 = await db.appointment.create({ data: { ...base, patientId: p2.id, startsAt: at(13), endsAt: at(12, 50) } }).catch((x) => x);
    expect(violatedConstraint(e2)).toBe("Appointment_ends_after_start");
  });

  it("anular una cita libera el hueco para otra reserva", async () => {
    const c = await makeClinic();
    const [p1, p2] = await patients(c, 2);
    const a = await createAppointment(c.ctx.RECEPTION, { patientId: p1.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(14) });
    await setAppointmentStatus(c.ctx.RECEPTION, a.id, "CANCELLED");
    await expect(createAppointment(c.ctx.RECEPTION, { patientId: p2.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(14) })).resolves.toBeTruthy();
  });

  it("reactivar una cita anulada cuyo hueco ya está ocupado da un aviso, no un error", async () => {
    const c = await makeClinic();
    const [p1, p2] = await patients(c, 2);
    const a = await createAppointment(c.ctx.RECEPTION, { patientId: p1.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(17) });
    await setAppointmentStatus(c.ctx.RECEPTION, a.id, "CANCELLED");
    await createAppointment(c.ctx.RECEPTION, { patientId: p2.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(17) });
    await expect(setAppointmentStatus(c.ctx.RECEPTION, a.id, "BOOKED")).rejects.toThrow("El profesional ya tiene una cita a esa hora");
  });

  it(`${N} clics en «Cerrar y facturar» de la misma cita: una sola factura`, async () => {
    const c = await makeClinic();
    const a = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(15) });
    const { ok } = await race(Array.from({ length: N }, () => () => completeAppointment(c.ctx.RECEPTION, a.id)));
    expect(ok.length).toBe(N);
    expect(await invoiceForAppointment(c.ctx.RECEPTION, a.id)).toBeTruthy();
    expect(await db.invoiceLine.count({ where: { invoice: { patientId: c.patient.id } } })).toBe(1);
  });

  it("cerrar y anular la misma cita a la vez: gana una y la otra recibe un aviso", async () => {
    const c = await makeClinic();
    for (let i = 0; i < 5; i++) {
      const a = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.users.DOCTOR.id, serviceId: c.services.consult.id, startsAt: at(16, i * 30) });
      const { ok, messages } = await race([() => completeAppointment(c.ctx.RECEPTION, a.id), () => setAppointmentStatus(c.ctx.RECEPTION, a.id, "CANCELLED")]);
      expect(ok.length).toBe(1);
      expect(messages.length).toBe(1);
      const final = await db.appointment.findUniqueOrThrow({ where: { id: a.id } });
      const invoiced = await db.invoiceLine.count({ where: { invoice: { appointmentId: a.id } } });
      // Cerrada ⇒ exactamente una factura; anulada ⇒ ninguna.
      expect(invoiced).toBe(final.status === "DONE" ? 1 : 0);
      expect(["DONE", "CANCELLED"]).toContain(final.status);
    }
  });
});

describe("cambios perdidos: bloqueo optimista con versión", () => {
  it(`${N} personas guardan la misma ficha abierta a la vez: entra una y las demás reciben el aviso`, async () => {
    const c = await makeClinic();
    const v = (await getPatient(c.ctx.RECEPTION, c.patient.id)).version;
    const { ok, messages } = await race(Array.from({ length: N }, (_, i) => () =>
      updatePatient(c.ctx.RECEPTION, c.patient.id, { firstName: "Laura", lastName: `Meier-${i}` }, v)));
    expect(ok.length).toBe(1);
    expect(new Set(messages)).toEqual(new Set([STALE_PATIENT]));
    const after = await getPatient(c.ctx.RECEPTION, c.patient.id);
    expect(after.version).toBe(v + 1);
    expect(after.lastName).toBe(ok[0].lastName);
  });

  it("guardar con la versión vieja no pisa lo que otra persona guardó", async () => {
    const c = await makeClinic();
    const v = (await getPatient(c.ctx.RECEPTION, c.patient.id)).version;
    await updatePatient(c.ctx.DOCTOR, c.patient.id, { firstName: "Laura", lastName: "Meier", alerts: "Alergia a la lidocaína" }, v);
    await expect(updatePatient(c.ctx.DOCTOR, c.patient.id, { firstName: "Laura", lastName: "Meier", alerts: "" }, v)).rejects.toThrow(STALE_PATIENT);
    expect((await getPatient(c.ctx.DOCTOR, c.patient.id)).alerts).toBe("Alergia a la lidocaína");
  });

  it("una versión que no es un número no guarda nada", async () => {
    const c = await makeClinic();
    await expect(updatePatient(c.ctx.RECEPTION, c.patient.id, { firstName: "X", lastName: "Y" }, Number("abc"))).rejects.toThrow(STALE_PATIENT);
  });

  it("la versión la sube la base en cada cambio, aunque se escriba sin pasar por la aplicación", async () => {
    const c = await makeClinic();
    const before = await db.patient.findUniqueOrThrow({ where: { id: c.patient.id } });
    await db.$executeRaw`UPDATE "Patient" SET "town" = 'Bern', "version" = 0 WHERE "id" = ${c.patient.id}`;
    expect((await db.patient.findUniqueOrThrow({ where: { id: c.patient.id } })).version).toBe(before.version + 1);
  });

  it(`${N} anamnesis a la vez desde la misma versión: entra una, las demás reciben aviso (nadie pisa a nadie)`, async () => {
    const c = await makeClinic();
    const { ok, messages } = await race(Array.from({ length: N }, (_, i) => () => addAnamnesis(c.ctx.DOCTOR, c.patient.id, { allergies: `respuesta ${i}` }, 0)));
    expect(ok.length).toBe(1);
    expect(messages.every((m) => /Otra persona ha guardado/.test(m))).toBe(true);
    // Encadenadas (cada una tras ver la anterior): versiones seguidas, sin huecos.
    for (let v = 1; v < 5; v++) await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { allergies: `v${v + 1}` }, v);
    const versions = (await listAnamneses(c.ctx.DOCTOR, c.patient.id)).map((a) => a.version).sort((a, b) => a - b);
    expect(versions).toEqual([1, 2, 3, 4, 5]);
  });

  it(`${N} personas guardan los datos de facturación a la vez: entra una`, async () => {
    const c = await makeClinic();
    const b = await getClinicBilling(c.ctx.OWNER);
    const input = { name: b.name, street: b.street ?? "", houseNumber: b.houseNumber, postalCode: b.postalCode ?? "", town: b.town ?? "", country: "CH", iban: b.iban ?? "", vatRegistered: true, vatNumber: b.vatNumber, paymentTermDays: "30" };
    const { ok, messages } = await race(Array.from({ length: N }, (_, i) => () => updateClinicBilling(c.ctx.OWNER, { ...input, town: `Zürich ${i}` }, b.version)));
    expect(ok.length).toBe(1);
    expect(new Set(messages)).toEqual(new Set([STALE_SETTINGS]));
  });
});

describe("stock: ajustes a la vez nunca dejan un lote en negativo", () => {
  it(`${N} ajustes de -10 sobre un lote de 100: entran 10 y el lote queda a 0`, async () => {
    const c = await makeClinic();
    const { ok, messages } = await race(Array.from({ length: N }, () => () => adjustLot(c.ctx.OWNER, c.lot.id, -10, "Rotura")));
    expect(ok.length).toBe(10);
    expect(new Set(messages)).toEqual(new Set(["El ajuste dejaría el lote en negativo"]));
    expect(Number((await db.lot.findUniqueOrThrow({ where: { id: c.lot.id } })).quantity)).toBe(0);
    expect(await db.stockMovement.count({ where: { lotId: c.lot.id, type: "ADJUSTMENT" } })).toBe(10);
  });
});
