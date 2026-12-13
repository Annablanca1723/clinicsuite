// Fallos encontrados en las rondas de pruebas como usuaria real (hilo «Buscar fallos hasta 10 rondas limpias»).
// Cada prueba reproduce el fallo tal como lo vio la usuaria y comprueba el arreglo en la aplicación y en la base.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { lineNet, parseDiscountPercent } from "@/lib/money";
import { addAnamnesis, listAnamneses } from "@/modules/patients";
import { addLine, createInvoice, creditInvoice, getCreditNote, getInvoice, issueInvoice } from "@/modules/billing";
import { makeClinic } from "./helpers";

describe("anamnesis vacía (ronda, escenario 47)", () => {
  it("guardar el formulario en blanco no crea una versión nueva", async () => {
    const c = await makeClinic();
    const empty = { alergias: "", medicacion: "", anticoagulantes: "", embarazo: "", observaciones: "   " };
    await expect(addAnamnesis(c.ctx.DOCTOR, c.patient.id, empty)).rejects.toThrow(/vacía/);
    expect(await db.anamnesis.count({ where: { patientId: c.patient.id } })).toBe(0);
    // «Ninguna» es una respuesta: sí se guarda.
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { ...empty, alergias: "Ninguna" });
    // Vaciar una anamnesis que ya tenía respuestas tampoco deja una versión en blanco.
    await expect(addAnamnesis(c.ctx.DOCTOR, c.patient.id, empty)).rejects.toThrow(/vacía/);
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
