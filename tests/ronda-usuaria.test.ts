// Fallos encontrados en las rondas de pruebas como usuaria real (hilo «Buscar fallos hasta 10 rondas limpias»).
// Cada prueba reproduce el fallo tal como lo vio la usuaria y comprueba el arreglo en la aplicación y en la base.
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { lineNet, parseDiscountPercent } from "@/lib/money";
import { addAnamnesis, listAnamneses } from "@/modules/patients";
import { addLine, createInvoice, creditInvoice, dailyCash, exportBilling, getCreditNote, getInvoice, issueInvoice } from "@/modules/billing";
import { completeAppointment, createAppointment } from "@/modules/scheduling";
import { adjustLot, createProduct, receiveLot } from "@/modules/inventory";
import { swissYear } from "@/lib/format";
import { assertSwissTimeZone } from "@/lib/timezone";
import { makeBeautyClinic, makeClinic } from "./helpers";

describe("anamnesis vacía (ronda, escenario 47)", () => {
  it("guardar el formulario en blanco no crea una versión nueva", async () => {
    const c = await makeClinic();
    const empty = { alergias: "", medicacion: "", anticoagulantes: "", embarazo: "", observaciones: "   " };
    await expect(addAnamnesis(c.ctx.DOCTOR, c.patient.id, empty, 0)).rejects.toThrow(/vacía/);
    expect(await db.anamnesis.count({ where: { patientId: c.patient.id } })).toBe(0);
    // «Ninguna» es una respuesta: sí se guarda.
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { ...empty, alergias: "Ninguna" }, 0);
    // Vaciar una anamnesis que ya tenía respuestas tampoco deja una versión en blanco.
    await expect(addAnamnesis(c.ctx.DOCTOR, c.patient.id, empty, 1)).rejects.toThrow(/vacía/);
    const list = await listAnamneses(c.ctx.DOCTOR, c.patient.id);
    expect(list.map((a) => a.version)).toEqual([1]);
    expect(list[0].data.alergias).toBe("Ninguna");
  });
});

describe("descuento en la factura (ronda, escenario 76)", () => {
  it("parseDiscountPercent acepta «10», «12,5», «7 %» y rechaza lo demás", () => {
    expect(parseDiscountPercent("")).toBe(0);
    expect(parseDiscountPercent("10")).toBe(1000);
    expect(parseDiscountPercent("12,5")).toBe(1250);
    expect(parseDiscountPercent("7 %")).toBe(700);
    for (const bad of ["100", "-5", "abc", "10,555", "1e2"]) expect(() => parseDiscountPercent(bad)).toThrow(/Descuento no válido/);
  });

  it("lineNet con descuento redondea como la base (mitades hacia arriba, sin errores de coma flotante)", () => {
    expect(lineNet({ quantity: 1, unitPriceRappen: 22000, vatRateBp: 810, discountBp: 1000 })).toBe(19800);
    expect(lineNet({ quantity: 1.15, unitPriceRappen: 1999, vatRateBp: 810, discountBp: 333 })).toBe(2222); // 2222,30...
    expect(lineNet({ quantity: 3, unitPriceRappen: 1, vatRateBp: 0, discountBp: 5000 })).toBe(2); // 1,5 → 2
  });

  it("10 % en una línea: el IVA va sobre lo rebajado, se imprime y el abono copia el descuento", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "HydraFacial", quantity: 1, unitPriceRappen: 22000, vatRateBp: 810, discountBp: 1000 });
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Crema", quantity: 1, unitPriceRappen: 5000, vatRateBp: 810, kind: "PRODUCT" });
    const draft = await getInvoice(c.ctx.RECEPTION, inv.id);
    expect(draft.subtotalRappen).toBe(19800 + 5000);
    expect(draft.vatRappen).toBe(Math.round(24800 * 0.081)); // 2009
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    const issued = await getInvoice(c.ctx.RECEPTION, inv.id);
    const line = issued.lines.find((l) => l.description === "HydraFacial")!;
    expect(line.discountBp).toBe(1000);
    expect(line.lineTotalRappen).toBe(19800);
    // Abono de la línea rebajada: mismo descuento, mismo importe.
    const note = await creditInvoice(c.ctx.OWNER, inv.id, { lines: [{ invoiceLineId: line.id, quantity: 1 }], reason: "No quedó contenta" });
    expect(note.subtotalRappen).toBe(19800);
    const shown = await getCreditNote(c.ctx.RECEPTION, inv.id, note.id);
    expect(shown.lines[0].discountBp).toBe(1000);
    // Abonar el resto deja todo a cero.
    const rest = await creditInvoice(c.ctx.OWNER, inv.id, { lines: "ALL", reason: "Devuelve la crema" });
    expect(note.totalRappen + rest.totalRappen).toBe(issued.totalRappen);
  });

  it("rechaza descuentos imposibles y en prestaciones TARDOC", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    const base = { description: "Peeling", quantity: 1, unitPriceRappen: 12000, vatRateBp: 810 };
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...base, discountBp: 10000 })).rejects.toThrow(/Descuento no válido/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...base, discountBp: -100 })).rejects.toThrow(/Descuento no válido/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...base, discountBp: 12.5 })).rejects.toThrow(/Descuento no válido/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...base, unitPriceRappen: 1, discountBp: 9999 })).rejects.toThrow(/0 CHF/);
    await expect(addLine(c.ctx.RECEPTION, inv.id, { ...base, tardocCode: "AA.00.0010", discountBp: 500 })).rejects.toThrow(/TARDOC/);
  });

  it("la base no acepta una línea «rebajada» con un importe que no cuadra, ni copiar mal el descuento en un abono", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    // Descuento del 10 % pero importe sin rebajar (o rebajado de más): la base lo rechaza.
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 10000, vatRateBp: 810, discountBp: 1000, lineTotalRappen: 10000 } })).rejects.toThrow(/descuento incorrecto/);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 10000, vatRateBp: 810, discountBp: 1000, lineTotalRappen: 1 } })).rejects.toThrow(/descuento incorrecto/);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 10000, vatRateBp: 810, discountBp: 10000, lineTotalRappen: 0 } })).rejects.toThrow(/discount_range|0 CHF/);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 10000, vatRateBp: 0, discountBp: 500, tardocCode: "AA.00.0010", lineTotalRappen: 9500 } })).rejects.toThrow(/discount_not_tardoc/);
    // Abono escrito a mano en la base sin el descuento de la línea: se rechaza.
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Peeling", quantity: 2, unitPriceRappen: 10000, vatRateBp: 810, discountBp: 1000 });
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    const line = (await getInvoice(c.ctx.RECEPTION, inv.id)).lines[0];
    await expect(db.$transaction(async (tx) => {
      const n = await tx.creditNote.create({ data: { invoiceId: inv.id, clinicId: c.clinic.id, number: "C-2099-99999", reason: "x", subtotalRappen: 10000, vatRappen: 810, totalRappen: 10810, userId: c.users.OWNER.id } });
      await tx.creditNoteLine.create({ data: { creditNoteId: n.id, invoiceLineId: line.id, description: "Peeling", quantity: 1, unitPriceRappen: 10000, vatRateBp: 810, discountBp: 0, lineTotalRappen: 10000 } });
    })).rejects.toThrow(/mismo descuento/);
  });
});

describe("exportación legible (ronda, escenario 31)", () => {
  it("el HTML escapa todo lo escrito y no enseña identificadores ni huellas", async () => {
    const { readableExportHtml } = await import("@/modules/privacy/readable");
    const html = readableExportHtml({
      exportedAt: "2026-12-13T15:00:00.000Z",
      patient: { id: "c123secreto", firstName: "Ana", lastName: "<script>alert(1)</script>", basicInsurance: false, clinicId: "cl1" },
      notes: [{ id: "n1", body: "Línea 1\nLínea <b>2</b>", sha256: "ab".repeat(32) }],
      invoices: [{ number: "2026-00001", totalRappen: 37835, lines: [{ description: "Peeling", discountBp: 1000 }] }],
      appointments: [],
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("Línea 1<br>Línea &lt;b&gt;2&lt;/b&gt;");
    expect(html).not.toContain("c123secreto");
    expect(html).not.toContain("ab".repeat(32));
    expect(html).toContain("CHF 378.35");
    expect(html).toContain("10 %");
    expect(html).toContain("Ninguno.");
  });
});

describe("notas de tratamiento de la esteticista (ronda, escenario 10)", () => {
  it("la esteticista escribe y lee SOLO notas de tratamiento; médico y enfermería las ven en la historia", async () => {
    const { createNote, createTreatmentNote, getClinicalRecord, listTreatmentNotes, signTreatmentNote, updateNote, signNote } = await import("@/modules/clinical");
    const c = await makeClinic();
    await createNote(c.ctx.DOCTOR, c.patient.id, "Diagnóstico reservado: rosácea");
    const t = await createTreatmentNote(c.ctx.THERAPIST, c.patient.id, "HydraFacial, punta azul, piel algo enrojecida al terminar");
    const mine = await listTreatmentNotes(c.ctx.THERAPIST, c.patient.id);
    expect(mine.map((n) => n.body)).toEqual(["HydraFacial, punta azul, piel algo enrojecida al terminar"]);
    expect(JSON.stringify(mine)).not.toContain("rosácea");
    // Cifrada en la base, como las notas clínicas.
    expect((await db.clinicalNote.findUniqueOrThrow({ where: { id: t.id } })).body).not.toContain("HydraFacial");
    // Sigue sin ver la historia clínica, ni crear notas clínicas, ni tocar las suyas por la vía clínica.
    await expect(getClinicalRecord(c.ctx.THERAPIST, c.patient.id)).rejects.toThrow(/Sin permiso/);
    await expect(createNote(c.ctx.THERAPIST, c.patient.id, "x")).rejects.toThrow(/Sin permiso/);
    await expect(updateNote(c.ctx.THERAPIST, t.id, "cambiada")).rejects.toThrow(/Sin permiso/);
    await expect(signNote(c.ctx.THERAPIST, t.id)).rejects.toThrow(/Sin permiso/);
    // Recepción no ve ni escribe notas de tratamiento.
    await expect(listTreatmentNotes(c.ctx.RECEPTION, c.patient.id)).rejects.toThrow(/Sin permiso/);
    await expect(createTreatmentNote(c.ctx.RECEPTION, c.patient.id, "x")).rejects.toThrow(/Sin permiso/);
    // El médico y enfermería las ven dentro de la historia, marcadas.
    for (const who of [c.ctx.DOCTOR, c.ctx.NURSE]) {
      const rec = await getClinicalRecord(who, c.patient.id);
      expect(rec.notes.find((n) => n.id === t.id)?.kind).toBe("TREATMENT");
    }
    // Bloquear: solo la autora, y después no cambia ni por la base.
    await signTreatmentNote(c.ctx.THERAPIST, t.id);
    await expect(signTreatmentNote(c.ctx.THERAPIST, t.id)).rejects.toThrow(/firmada/);
    await expect(db.clinicalNote.update({ where: { id: t.id }, data: { body: "x" } })).rejects.toThrow();
    // Queda en el registro (sin el texto).
    const logged = await db.auditLog.findFirstOrThrow({ where: { action: "treatment_note.create", entityId: t.id } });
    expect(JSON.stringify(logged.detail)).not.toContain("HydraFacial");
  });

  it("la base impide que una esteticista escriba en la historia clínica o que una nota cambie de tipo", async () => {
    const c = await makeClinic();
    await expect(db.clinicalNote.create({ data: { patientId: c.patient.id, authorId: c.users.THERAPIST.id, body: "x", kind: "CLINICAL" } })).rejects.toThrow(/solo escribe notas de tratamiento/);
    await expect(db.clinicalNote.create({ data: { patientId: c.patient.id, authorId: c.users.DOCTOR.id, body: "x", kind: "TREATMENT" } })).rejects.toThrow(/son de la esteticista/);
    const n = await db.clinicalNote.create({ data: { patientId: c.patient.id, authorId: c.users.DOCTOR.id, body: "x" } });
    await expect(db.clinicalNote.update({ where: { id: n.id }, data: { kind: "TREATMENT" } })).rejects.toThrow(/no se puede cambiar/);
  });

  it("en la edición estética no existe (sin datos de salud)", async () => {
    const { createTreatmentNote } = await import("@/modules/clinical");
    const { makeBeautyClinic } = await import("./helpers");
    const b = await makeBeautyClinic();
    await expect(createTreatmentNote(b.ctx.THERAPIST, b.patient.id, "x")).rejects.toThrow(/Sin permiso/);
  });
});

describe("anamnesis guardada a la vez por dos personas (ronda 2, escenario 221)", () => {
  it("la segunda que guarda sobre la misma versión recibe aviso y no borra lo de la primera", async () => {
    const c = await makeClinic();
    // Las dos abren la ficha sin anamnesis (versión 0) y guardan cada una un dato distinto.
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { alergias: "Látex", medicacion: "" }, 0);
    await expect(addAnamnesis(c.ctx.NURSE, c.patient.id, { alergias: "", medicacion: "Ibuprofeno" }, 0)).rejects.toThrow(/Otra persona ha guardado/);
    const list = await listAnamneses(c.ctx.DOCTOR, c.patient.id);
    expect(list).toHaveLength(1);
    expect(list[0].data.alergias).toBe("Látex");
    // Tras ver la nueva versión, sí puede guardar (y mantiene la alergia).
    await addAnamnesis(c.ctx.NURSE, c.patient.id, { alergias: "Látex", medicacion: "Ibuprofeno" }, 1);
    // De verdad a la vez: de 10 que parten de la misma versión, solo entra una.
    const res = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => addAnamnesis(c.ctx.DOCTOR, c.patient.id, { observaciones: `n${i}` }, 2)));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.anamnesis.count({ where: { patientId: c.patient.id } })).toBe(3);
    // Un formulario sin versión de partida (-1) nunca pisa.
    await expect(addAnamnesis(c.ctx.DOCTOR, c.patient.id, { observaciones: "x" }, -1)).rejects.toThrow(/Otra persona/);
  });
});

describe("revisión de la PR 36", () => {
  it("O2: 3 × 3,33 CHF con 10 % se abona entera en tres abonos (la última parte lleva el resto)", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Ampolla", quantity: 3, unitPriceRappen: 333, vatRateBp: 810, discountBp: 1000, kind: "PRODUCT" });
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    const issued = await getInvoice(c.ctx.RECEPTION, inv.id);
    const line = issued.lines[0];
    expect(line.lineTotalRappen).toBe(899);
    const a = await creditInvoice(c.ctx.OWNER, inv.id, { lines: [{ invoiceLineId: line.id, quantity: 1 }], reason: "a" });
    const b = await creditInvoice(c.ctx.OWNER, inv.id, { lines: [{ invoiceLineId: line.id, quantity: 1 }], reason: "b" });
    const last = await creditInvoice(c.ctx.OWNER, inv.id, { lines: "ALL", reason: "c" });
    expect([a.subtotalRappen, b.subtotalRappen, last.subtotalRappen]).toEqual([300, 300, 299]);
    expect(a.totalRappen + b.totalRappen + last.totalRappen).toBe(issued.totalRappen);
    expect((await getInvoice(c.ctx.RECEPTION, inv.id)).status).toBe("CREDITED");
    // La vista del abono final cuadra con lo guardado (usa el importe guardado, no el recalculado).
    const shown = await getCreditNote(c.ctx.RECEPTION, inv.id, last.id);
    expect(shown.vatBreakdown.reduce((s, x) => s + x.netRappen, 0)).toBe(299);
  });

  it("O2 en la base: la última parte de una línea tiene que llevar justo el resto", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Ampolla", quantity: 1, unitPriceRappen: 333, vatRateBp: 810, discountBp: 1000, kind: "PRODUCT" });
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    const line = (await getInvoice(c.ctx.RECEPTION, inv.id)).lines[0];
    await expect(db.$transaction(async (tx) => {
      const n = await tx.creditNote.create({ data: { invoiceId: inv.id, clinicId: c.clinic.id, number: "C-2099-99998", reason: "x", subtotalRappen: 1, vatRappen: 0, totalRappen: 1, userId: c.users.OWNER.id } });
      await tx.creditNoteLine.create({ data: { creditNoteId: n.id, invoiceLineId: line.id, description: "Ampolla", quantity: 1, unitPriceRappen: 333, vatRateBp: 810, discountBp: 1000, lineTotalRappen: 1 } });
    })).rejects.toThrow(/resto de la línea/);
  });

  it("O3: la anamnesis no se cambia, no se borra y no se vacía por la base", async () => {
    const c = await makeClinic();
    const a = await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { alergias: "Látex" }, 0);
    await expect(db.anamnesis.update({ where: { id: a.id }, data: { data: "v1:otra" } })).rejects.toThrow(/no se cambia ni se borra/);
    await expect(db.anamnesis.delete({ where: { id: a.id } })).rejects.toThrow(/no se cambia ni se borra/);
    await expect(db.$executeRawUnsafe(`TRUNCATE "Anamnesis" CASCADE`)).rejects.toThrow(/no se puede vaciar/);
    expect((await listAnamneses(c.ctx.DOCTOR, c.patient.id))[0].data.alergias).toBe("Látex");
  });

  it("O4: sin versión de partida no se guarda nunca", async () => {
    const c = await makeClinic();
    await expect(addAnamnesis(c.ctx.DOCTOR, c.patient.id, { alergias: "x" }, undefined as unknown as number)).rejects.toThrow(/Otra persona/);
    await expect(addAnamnesis(c.ctx.DOCTOR, c.patient.id, { alergias: "x" }, NaN)).rejects.toThrow(/Otra persona/);
    expect(await db.anamnesis.count({ where: { patientId: c.patient.id } })).toBe(0);
  });

  it("m2: una factura TARDOC no acepta descuento (app y base)", async () => {
    const c = await makeClinic();
    const inv = await db.invoice.create({ data: { clinicId: c.clinic.id, patientId: c.patient.id, billingType: "TARDOC" } });
    await expect(addLine(c.ctx.RECEPTION, inv.id, { description: "Consulta", quantity: 1, unitPriceRappen: 9000, vatRateBp: 0, discountBp: 1000 })).rejects.toThrow(/TARDOC no lleva descuentos/);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 1, unitPriceRappen: 9000, vatRateBp: 0, discountBp: 1000, lineTotalRappen: 8100 } })).rejects.toThrow(/TARDOC no lleva descuentos/);
  });

  it("m3: ninguna línea lleva un importe distinto de cantidad × precio («descuento escondido»)", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "x", quantity: 2, unitPriceRappen: 10000, vatRateBp: 810, lineTotalRappen: 1000 } })).rejects.toThrow(/incorrecto/);
    // lineNet (JS) y cs_line_net (base) coinciden en casos con decimales.
    for (const [q, u, d] of [[1.15, 1999, 0], [0.29, 4950, 0], [2.5, 333, 1250], [99.99, 1, 9999], [3, 333, 1000]] as const) {
      const [row] = await db.$queryRaw<{ n: bigint }[]>`SELECT public.cs_line_net(${q}::numeric, ${u}::int, ${d}::int) AS n`;
      expect(Number(row.n)).toBe(lineNet({ quantity: q, unitPriceRappen: u, vatRateBp: 0, discountBp: d }));
    }
  });

  it("m4: el autor de una nota no cambia y tiene que ser de la clínica de la paciente", async () => {
    const { createTreatmentNote } = await import("@/modules/clinical");
    const c = await makeClinic();
    const other = await makeClinic();
    const t = await createTreatmentNote(c.ctx.THERAPIST, c.patient.id, "Peeling");
    await expect(db.clinicalNote.update({ where: { id: t.id }, data: { authorId: c.users.DOCTOR.id } })).rejects.toThrow(/no se pueden cambiar/);
    await expect(db.clinicalNote.create({ data: { patientId: c.patient.id, authorId: other.users.THERAPIST.id, body: "x", kind: "TREATMENT" } })).rejects.toThrow(/clínica de la paciente/);
  });
});

describe("hora suiza en todos los procesos (ronda 2, escenarios 104 y 105)", () => {
  it("todo script que ejecuta código de la app fija TZ=Europe/Zurich", async () => {
    // Sin TZ, la demo se sembraba con el día y las horas UTC: entre las 00:00 y la 01:00 de Zúrich las citas de
    // «hoy» salían en el día anterior (y el worker o la conservación calcularían días en UTC).
    const { readFileSync } = await import("node:fs");
    const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts as Record<string, string>;
    const runs = Object.entries(scripts).filter(([, cmd]) => /\b(tsx |next (dev|start)|vitest)/.test(cmd));
    expect(runs.length).toBeGreaterThan(5);
    expect(runs.filter(([, cmd]) => !/TZ=Europe\/Zurich /.test(cmd)).map(([k]) => k)).toEqual([]);
  });
});

describe("marca «curativa» solo donde existe (revisión PR 37, C1)", () => {
  const tomorrow9 = () => new Date(new Date(Date.now() + 86400_000).setUTCHours(9, 0, 0, 0));

  it("salón sin IVA: la factura de una limpieza facial completada NO lleva «asistencia sanitaria curativa»", async () => {
    const b = await makeBeautyClinic(); // edición BEAUTY, no inscrita en el IVA: todo va al 0 %
    const a = await createAppointment(b.ctx.RECEPTION, { patientId: b.patient.id, practitionerId: b.ctx.THERAPIST.userId, serviceId: b.services.facial.id, roomId: b.room.id, startsAt: tomorrow9() });
    await completeAppointment(b.ctx.THERAPIST, a.id);
    const lines = await db.invoiceLine.findMany({ where: { invoice: { appointmentId: a.id } } });
    expect(lines).toHaveLength(1);
    expect(lines[0].vatRateBp).toBe(0);
    expect(lines[0].curative).toBe(false);
    // Lo que sale en la exportación (datos.json) tampoco lo dice.
    const exported = await exportBilling(b.ctx.OWNER, b.patient.id);
    expect(JSON.stringify(exported)).not.toMatch(/"curative":true/);
    // Y a mano tampoco se puede marcar en un salón.
    const inv = await createInvoice(b.ctx.RECEPTION, b.patient.id);
    await expect(addLine(b.ctx.RECEPTION, inv.id, { description: "Masaje", quantity: 1, unitPriceRappen: 8000, vatRateBp: 0, curative: true })).rejects.toThrow(/inscrita en el IVA/);
    // Ni por la base (defensa en profundidad).
    await expect(db.invoiceLine.create({ data: { invoiceId: inv.id, description: "Masaje", quantity: 1, unitPriceRappen: 8000, vatRateBp: 0, curative: true, lineTotalRappen: 8000 } })).rejects.toThrow(/edición estética/);
  });

  it("clínica no inscrita en el IVA: tampoco marca «curativa» (todo va al 0 % por no estar inscrita, no por ser curativo)", async () => {
    const c = await makeClinic();
    await db.clinic.update({ where: { id: c.clinic.id }, data: { vatRegistered: false, vatNumber: null } });
    const svc = await db.service.create({ data: { clinicId: c.clinic.id, name: "Peeling", durationMin: 30, priceRappen: 9000, vatRateBp: 0 } });
    const a = await createAppointment(c.ctx.RECEPTION, { patientId: c.patient.id, practitionerId: c.ctx.NURSE.userId, serviceId: svc.id, roomId: c.room.id, startsAt: tomorrow9() });
    await completeAppointment(c.ctx.RECEPTION, a.id);
    const line = await db.invoiceLine.findFirstOrThrow({ where: { invoice: { appointmentId: a.id } } });
    expect(line.curative).toBe(false);
  });
});

describe("«hoy», cierre de caja y año de la factura en hora suiza aunque el proceso no tenga TZ (revisión PR 37, C2)", () => {
  const savedTz = process.env.TZ;
  afterEach(() => { process.env.TZ = savedTz; vi.useRealTimers(); });

  it("con TZ=UTC a las 00:30 de Zúrich, el cierre de caja cuenta el cobro de las 00:15 y no el de las 23:45 de ayer", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Limpieza facial", quantity: 1, unitPriceRappen: 10000, vatRateBp: 810 });
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    // 15/12/2026 00:15 en Zúrich = 14/12 23:15 UTC; 14/12 23:45 en Zúrich = 14/12 22:45 UTC.
    await db.payment.create({ data: { invoiceId: inv.id, amountRappen: 1500, method: "CASH", userId: c.ctx.RECEPTION.userId, receivedAt: new Date("2026-12-14T23:15:00Z") } });
    await db.payment.create({ data: { invoiceId: inv.id, amountRappen: 700, method: "CARD", userId: c.ctx.RECEPTION.userId, receivedAt: new Date("2026-12-14T22:45:00Z") } });
    process.env.TZ = "UTC";
    expect(new Date("2026-12-14T23:30:00Z").getHours()).toBe(23); // el proceso de verdad está en UTC
    const cash = await dailyCash(c.ctx.RECEPTION, new Date("2026-12-14T23:30:00Z"));
    expect(cash.byMethod).toEqual({ CASH: 1500 });
    const yesterday = await dailyCash(c.ctx.RECEPTION, new Date("2026-12-14T12:00:00Z"));
    expect(yesterday.byMethod).toEqual({ CARD: 700 });
  });

  it("con TZ=UTC en Nochevieja a las 00:30 de Zúrich, la factura y el abono ya llevan el año nuevo", async () => {
    const c = await makeClinic();
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Limpieza facial", quantity: 1, unitPriceRappen: 10000, vatRateBp: 810 });
    process.env.TZ = "UTC";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T23:30:00Z") }); // 01/01/2027 00:30 en Zúrich
    expect(swissYear(new Date())).toBe(2027);
    const issued = await issueInvoice(c.ctx.RECEPTION, inv.id);
    expect(issued.number).toMatch(/2027/);
    const note = await creditInvoice(c.ctx.OWNER, inv.id, { lines: "ALL", reason: "Error" });
    expect(note.number).toMatch(/2027/);
  });

  it("los procesos se niegan a arrancar sin la zona horaria de Zúrich", () => {
    expect(() => assertSwissTimeZone("UTC")).toThrow(/Europe\/Zurich/);
    expect(() => assertSwissTimeZone("Europe/Zurich")).not.toThrow();
  });
});

describe("stock (ronda 4, escenarios 259 y 265)", () => {
  it("una entrada de mercancía con la caducidad ya pasada o imposible se rechaza", async () => {
    const c = await makeClinic();
    const base = { productId: c.product.id, quantity: 10 };
    await expect(receiveLot(c.ctx.NURSE, { ...base, lotNumber: "CAD-1", expiresAt: new Date(Date.now() - 3 * 86400_000) })).rejects.toThrow(/ya está caducado/);
    await expect(receiveLot(c.ctx.NURSE, { ...base, lotNumber: "CAD-2", expiresAt: new Date(NaN) })).rejects.toThrow(/caducidad no válida/i);
    await expect(receiveLot(c.ctx.NURSE, { ...base, lotNumber: "CAD-3", expiresAt: new Date("2099-01-01T00:00:00Z") })).rejects.toThrow(/más de 20 años/);
    expect(await db.lot.count({ where: { lotNumber: { startsWith: "CAD-" }, productId: c.product.id } })).toBe(0);
    await receiveLot(c.ctx.NURSE, { ...base, lotNumber: "OK-1", expiresAt: new Date(Date.now() + 200 * 86400_000) });
  });

  it("stock mínimo «abc» (NaN), negativo o con 3 decimales: aviso claro en vez de «Error inesperado»", async () => {
    const c = await makeClinic();
    for (const minStock of [NaN, -1, 1.234]) {
      await expect(createProduct(c.ctx.OWNER, { name: `Sérum ${minStock}`, unit: "UNIT", isInjectable: false, minStock })).rejects.toThrow(/Stock mínimo no válido/);
    }
    const p = await createProduct(c.ctx.OWNER, { name: "Sérum bueno", unit: "UNIT", isInjectable: false, minStock: 2.5 });
    expect(Number(p.minStock)).toBe(2.5);
  });
});

describe("revisión PR 38", () => {
  it("C1: no entra mercancía en un lote existente ya caducado, aunque se teclee una fecha futura", async () => {
    const c = await makeClinic();
    const old = await db.lot.create({ data: { productId: c.product.id, lotNumber: "VIEJO", expiresAt: new Date(Date.now() - 10 * 86400_000), quantity: 1 } });
    await expect(receiveLot(c.ctx.NURSE, { productId: c.product.id, lotNumber: "VIEJO", expiresAt: new Date(Date.now() + 365 * 86400_000), quantity: 50 })).rejects.toThrow(/ya está caducado/);
    expect(Number((await db.lot.findUniqueOrThrow({ where: { id: old.id } })).quantity)).toBe(1);
  });

  it("C1: mismo nº de lote con otra caducidad: se avisa en vez de ignorar la fecha; con la misma fecha suma", async () => {
    const c = await makeClinic();
    const other = new Date(c.lot.expiresAt.getTime() + 400 * 86400_000);
    await expect(receiveLot(c.ctx.NURSE, { productId: c.product.id, lotNumber: c.lot.lotNumber, expiresAt: other, quantity: 1 })).rejects.toThrow(/ya existe con caducidad/);
    const sameDay = new Date(`${c.lot.expiresAt.toISOString().slice(0, 10)}T00:00:00Z`);
    const r = await receiveLot(c.ctx.NURSE, { productId: c.product.id, lotNumber: c.lot.lotNumber, expiresAt: sameDay, quantity: 5 });
    expect(Number(r.quantity)).toBe(Number(c.lot.quantity) + 5);
  });

  it("C2: cantidades imposibles en la entrada y en el ajuste dan aviso claro, nunca «Error inesperado» ni redondeo silencioso", async () => {
    const c = await makeClinic();
    const exp = new Date(Date.now() + 30 * 86400_000);
    for (const quantity of [1e12, NaN, Infinity, 1.234, -3, 0]) {
      await expect(receiveLot(c.ctx.NURSE, { productId: c.product.id, lotNumber: `Q-${quantity}`, expiresAt: exp, quantity })).rejects.toThrow(/La cantidad/);
    }
    for (const delta of [NaN, 1e12, 1.234, 0, -Infinity]) {
      await expect(adjustLot(c.ctx.NURSE, c.lot.id, delta, "recuento")).rejects.toThrow(/La cantidad del ajuste/);
    }
    await expect(createProduct(c.ctx.OWNER, { name: "Inf", unit: "UNIT", isInjectable: false, minStock: Infinity })).rejects.toThrow(/Stock mínimo no válido/);
    await adjustLot(c.ctx.NURSE, c.lot.id, -2.5, "rotura");
    expect(Number((await db.lot.findUniqueOrThrow({ where: { id: c.lot.id } })).quantity)).toBe(Number(c.lot.quantity) - 2.5);
  });

  it("el ajuste y la retirada siguen funcionando sobre un lote caducado", async () => {
    const c = await makeClinic();
    const old = await db.lot.create({ data: { productId: c.product.id, lotNumber: "CAD-AJ", expiresAt: new Date(Date.now() - 86400_000), quantity: 3 } });
    await adjustLot(c.ctx.NURSE, old.id, -3, "Caducado, a destruir");
    expect(Number((await db.lot.findUniqueOrThrow({ where: { id: old.id } })).quantity)).toBe(0);
  });
});
