import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { orNotFound } from "@/lib/pages";
import { addAnamnesis, clinicalWarnings, getPatient, listAnamneses, updatePatient } from "@/modules/patients";
import type { PhotoKind } from "@prisma/client";
import { activeLegalHold, releaseLegalHold, collectConsent, consentText, validTreatmentConsents, createNote, createTreatmentNote, listTreatmentNotes, signTreatmentNote, getClinicalRecord, listConsentTemplates, hasPhotoConsent, listPhotos, recordInjection, retractPhoto, RETRACT_REASONS, revokeConsent, signNote, uploadPhoto, correctInjection, voidInjection, moveInjectionToPatient, CORRECTION_REASONS, VOID_REASONS, INJECTION_FIX_LABEL, CORRECTION_WINDOW_MS, type CorrectionReason, type VoidReason } from "@/modules/clinical";
import { PatientPicker } from "@/components/patient-picker";
import { BusinessError } from "@/lib/errors";
import { sha256 } from "@/lib/crypto";
import { listActiveDoctors } from "@/lib/users";
import { listPatientAppointments } from "@/modules/scheduling";
import { listPatientInvoices } from "@/modules/billing";
import { usableLots } from "@/modules/inventory";
import { can, isPhysician } from "@/lib/rbac";
import { runOnce, str, optStr } from "@/lib/actions";
import { chf } from "@/lib/money";
import { fDate, fDateTime, isoDay, STATUS_LABEL, UNIT_LABEL } from "@/lib/format";
import { Flash } from "@/components/flash";
import { SignaturePad } from "@/components/signature-pad";
import { BlockError, BlockedAction } from "@/components/block-error";
import { failed, load, valueOr } from "@/lib/blocks";
import { consentBlockers, injectionBlockers, photoUploadBlockers } from "./gates";

const ANAMNESIS_QUESTIONS: { key: string; label: string }[] = [
  { key: "alergias", label: "Alergias (medicamentos, lidocaína, látex…)" },
  { key: "medicacion", label: "Medicación actual" },
  { key: "anticoagulantes", label: "Anticoagulantes o aspirina" },
  { key: "embarazo", label: "Embarazo o lactancia" },
  { key: "autoinmunes", label: "Enfermedades autoinmunes o neuromusculares" },
  { key: "herpes", label: "Herpes labial recurrente" },
  { key: "previos", label: "Tratamientos estéticos previos (producto, fecha)" },
  { key: "observaciones", label: "Observaciones" },
];

const back = (id: string) => `/pacientes/${id}`;

async function saveData(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("patient.edit");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () =>
    updatePatient(ctx, id, {
      firstName: str(form, "firstName"), lastName: str(form, "lastName"), birthDate: optStr(form, "birthDate"),
      sex: optStr(form, "sex"), phone: optStr(form, "phone"), email: optStr(form, "email"), street: optStr(form, "street"), houseNumber: optStr(form, "houseNumber"),
      postalCode: optStr(form, "postalCode"), town: optStr(form, "town"), country: optStr(form, "country") ?? "CH",
      basicInsurance: form.get("basicInsurance") === "on",
      insurer: optStr(form, "insurer"), insuranceNumber: optStr(form, "insuranceNumber"), ahvNumber: optStr(form, "ahvNumber"),
      alerts: optStr(form, "alerts"),
      marketingConsent: form.get("marketingConsent") === "on"
    }, Number(str(form, "version"))),
  );
}

async function saveAnamnesis(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("clinical.edit");
  const id = str(form, "id");
  const answers = Object.fromEntries(ANAMNESIS_QUESTIONS.map((q) => [q.key, str(form, q.key)]));
  // Sin versión de partida (formulario antiguo en caché) cuenta como conflicto: mejor repetir que pisar.
  const raw = str(form, "baseVersion");
  const base = /^\d+$/.test(raw) ? Number(raw) : -1;
  await runOnce(form, ctx, back(id), () => addAnamnesis(ctx, id, answers, base));
}

async function addNote(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("clinical.edit");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () => createNote(ctx, id, str(form, "body"), optStr(form, "appointmentId")));
}

async function addTreatmentNote(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("treatment.note");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () => createTreatmentNote(ctx, id, str(form, "body"), optStr(form, "appointmentId")));
}

async function signTreatment(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("treatment.note");
  await runOnce(form, ctx, back(str(form, "id")), () => signTreatmentNote(ctx, str(form, "noteId")));
}

async function sign(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("clinical.sign");
  await runOnce(form, ctx, back(str(form, "id")), () => signNote(ctx, str(form, "noteId")));
}

async function inject(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("injection.create");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () =>
    recordInjection(ctx, {
      patientId: id, lotId: str(form, "lotId"), zone: str(form, "zone"),
      quantity: Number(str(form, "quantity").replace(",", ".")), appointmentId: optStr(form, "appointmentId"),
      warningsReviewed: form.get("warningsReviewed") === "on", supervisingDoctorId: optStr(form, "supervisingDoctorId"),
    }),
  );
}

// ---------- Corregir una inyección mal anotada (F14) ----------

async function fixInjection(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("injection.create");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () =>
    correctInjection(ctx, str(form, "injectionId"), {
      reasons: form.getAll("reasons").map(String) as CorrectionReason[], detail: str(form, "detail"),
      lotId: str(form, "lotId"), zone: str(form, "zone"), quantity: Number(str(form, "quantity").replace(",", ".")),
    }),
  );
}

async function annulInjection(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("injection.create");
  const id = str(form, "id");
  const reason = str(form, "reason") as VoidReason;
  const target = optStr(form, "patientId");
  // Paciente equivocada con la paciente correcta elegida: se anula aquí y se anota allí (y se va a su ficha).
  if (reason === "PACIENTE_EQUIVOCADA" && target) {
    await runOnce(form, ctx, back(id), () =>
      moveInjectionToPatient(ctx, str(form, "injectionId"), { patientId: target, detail: str(form, "detail"), warningsReviewed: form.get("warningsReviewed") === "on" }),
      (moved) => `/pacientes/${moved.patientId}?ok=1&revisaAnamnesis=1`,
    );
    return;
  }
  await runOnce(form, ctx, back(id), () => voidInjection(ctx, str(form, "injectionId"), { reason, detail: str(form, "detail") }));
}

async function consent(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("consent.collect");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () =>
    collectConsent(ctx, { patientId: id, templateId: str(form, "templateId"), signedByName: str(form, "signedByName"), signatureData: optStr(form, "signature"), shownSha256: optStr(form, "shownSha256") ?? "", informedById: optStr(form, "informedById") }),
  );
}

const PHOTO_KIND: Record<PhotoKind, string> = { BEFORE: "Antes", AFTER: "Después", FOLLOW_UP: "Control" };

async function photo(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("clinical.edit");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), async () => {
    const file = form.get("photo");
    if (!(file instanceof File) || file.size === 0) throw new BusinessError("Elige o haz una foto");
    await uploadPhoto(ctx, {
      patientId: id, kind: str(form, "kind") as PhotoKind, zone: optStr(form, "zone"), note: optStr(form, "note"),
      appointmentId: optStr(form, "appointmentId"), file: Buffer.from(await file.arrayBuffer()),
    });
  });
}

async function retract(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("clinical.edit");
  await runOnce(form, ctx, back(str(form, "id")), () => retractPhoto(ctx, str(form, "photoId"), str(form, "reason")));
}

async function releaseHold(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("patient.view");
  await runOnce(form, ctx, back(str(form, "id")), async () => {
    // Al levantarlo, los datos pueden destruirse cuando venza su plazo: hace falta confirmarlo.
    if (form.get("confirm") !== "on") throw new BusinessError("Marca la casilla para confirmar que la reclamación o el requerimiento está cerrado");
    await releaseLegalHold(ctx, str(form, "id"));
  });
}

async function revoke(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("consent.collect");
  await runOnce(form, ctx, back(str(form, "id")), async () => {
    // Revocar no se puede deshacer: hace falta confirmarlo.
    if (form.get("confirm") !== "on") throw new BusinessError("Marca la casilla para confirmar la revocación (no se puede deshacer)");
    await revokeConsent(ctx, str(form, "consentId"));
  });
}

export default async function PatientPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string>> }) {
  const { ctx, user } = await requireCtx("patient.view");
  const { id } = await params;
  const sp = await searchParams;
  const p = await orNotFound(getPatient(ctx, id));
  const clinical = can(ctx, "clinical.view");
  const medical = ctx.edition === "MEDICAL";
  const injects = can(ctx, "injection.create");
  // Cada parte se carga por separado: si una falla, esa parte avisa y el resto de la ficha funciona.
  const [recordR, anamnesesR, lotsR, templatesR, apptsR, invoicesR, photosR, photoConsentR, warningsR, validConsentsR, doctorsR, holdR] = await Promise.all([
    load("historia clínica", async () => (clinical ? getClinicalRecord(ctx, id) : null)),
    load("anamnesis", async () => (clinical ? listAnamneses(ctx, id) : [])),
    load("lotes", async () => (injects ? usableLots(ctx) : [])),
    load("plantillas de consentimiento", async () => (can(ctx, "consent.collect") ? listConsentTemplates(ctx) : [])),
    load("citas", () => listPatientAppointments(ctx, id)),
    load("facturas", async () => (can(ctx, "billing.view") ? listPatientInvoices(ctx, id) : [])),
    load("fotos", async () => (clinical ? listPhotos(ctx, id) : [])),
    load("consentimiento de fotos", async () => (clinical ? hasPhotoConsent(ctx, id) : false)),
    load("avisos clínicos", async () => (injects ? (await clinicalWarnings(ctx, id)).items : [])),
    load("consentimientos vigentes", async () => (injects ? validTreatmentConsents(ctx, id) : [])),
    load("médicos", async () => (injects || can(ctx, "consent.collect") ? listActiveDoctors(ctx) : [])),
    // Bloqueo legal: dirección lo ve y lo levanta aquí, sin ver datos de salud (sea o no médica).
    load("bloqueo legal", async () => (ctx.role === "OWNER" && medical ? activeLegalHold(ctx, id) : null)),
  ]);
  // Esteticista de la clínica médica: solo sus notas de tratamiento (quien ve la historia ya las tiene dentro).
  const treatmentR = await load("notas de tratamiento", async () => (!clinical && can(ctx, "treatment.note") ? listTreatmentNotes(ctx, id) : []));
  const record = valueOr(recordR, null);
  const anamneses = valueOr(anamnesesR, []);
  const lots = valueOr(lotsR, []);
  const templates = valueOr(templatesR, []);
  const appts = valueOr(apptsR, []);
  const invoices = valueOr(invoicesR, []);
  const photos = valueOr(photosR, []);
  const photoConsent = valueOr(photoConsentR, false);
  const warnings = valueOr(warningsR, []);
  const validConsents = valueOr(validConsentsR, []);
  const doctors = valueOr(doctorsR, []);
  const hold = valueOr(holdR, null);
  // Seguridad clínica: estos formularios solo se ofrecen si TODO lo que necesitan se ha cargado (./gates.ts).
  const injectionBlocked = injectionBlockers({ record: recordR, warnings: warningsR, anamneses: anamnesesR, validConsents: validConsentsR, lots: lotsR, doctors: doctorsR });
  const consentBlocked = consentBlockers({ templates: templatesR, doctors: doctorsR });
  const photoUploadBlocked = photoUploadBlockers({ photoConsent: photoConsentR });
  const productName = new Map(lots.map((l) => [l.product.id, l.product.name]));
  // Consentimiento elegido para firmar: su texto completo se muestra antes de la firma.
  const toSign = templates.find((t) => t.id === sp.consentimiento) ?? null;
  const photoZones = [...new Set(photos.map((ph) => ph.zone ?? "Sin zona"))];
  const todayAppts = appts.filter((a) => isoDay(a.startsAt) === isoDay(new Date()));
  const last = anamneses[0];
  const physician = isPhysician(ctx);
  // Citas con factura emitida: al corregir una inyección de esas citas se avisa del abono (F14, C8).
  const issuedAppts = new Set(invoices.filter((inv) => inv.status !== "DRAFT" && inv.status !== "CANCELLED" && inv.appointmentId).map((inv) => inv.appointmentId as string));

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      {sp.revisaAnamnesis && clinical && <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900" data-testid="review-anamnesis">Se ha anotado aquí una inyección que estaba en otra ficha: revisa ahora la anamnesis de esta paciente.</div>}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="h1">{p.firstName} {p.lastName}</h1>
          <p className="text-sm text-stone-500">
            {p.birthDate ? `Nacimiento ${fDate(p.birthDate)} · ` : ""}{p.phone ?? "sin teléfono"} · {p.email ?? "sin email"}
          </p>
        </div>
        {can(ctx, "privacy.export") && <a className="btn-secondary" href={`/pacientes/${id}/exportaciones`}>Exportar datos (nLPD)</a>}
      </div>

      {p.alerts && <div className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900"><b>Alertas médicas:</b> {p.alerts}</div>}
      {!clinical && p.hasAlerts && <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">Esta paciente tiene alertas médicas. Consulta con el personal clínico.</div>}

      <div className="grid gap-6 xl:grid-cols-2">
        {/* Inyectables */}
        {clinical && !recordR.ok && (
          <section className="card">
            <h2 className="h2">Inyectables, notas y consentimientos</h2>
            <BlockError what="La historia clínica" failures={failed(recordR)} />
          </section>
        )}
        {record && (
          <section className="card">
            <h2 className="h2">Inyectables y trazabilidad</h2>
            <table className="table">
              <thead><tr><th>Fecha</th><th>Producto · lote</th><th>Zona</th><th>Dosis</th><th>Por</th></tr></thead>
              <tbody>
                {record.injections.map((i) => {
                  const voided = i.void;
                  const late = Date.now() - i.administeredAt.getTime() > CORRECTION_WINDOW_MS;
                  const canFix = injects && !voided && (physician || (i.practitionerId === user.id && !late));
                  const canAnnul = injects && physician && !voided;
                  const canMove = injects && physician && voided?.reasons.includes("PACIENTE_EQUIVOCADA") && !i.movedTo;
                  const billed = !!i.appointmentId && issuedAppts.has(i.appointmentId);
                  return (
                    <tr key={i.id} data-testid="injection-row" className={voided ? "text-stone-400" : undefined}>
                      <td>
                        <span className={voided ? "line-through" : undefined}>{fDateTime(i.administeredAt)}</span>
                        {i.createdAt.getTime() - i.administeredAt.getTime() > 10 * 60_000 && <div className="text-xs">anotada {fDateTime(i.createdAt)}</div>}
                      </td>
                      <td>
                        <span className={voided ? "line-through" : undefined}>{i.lot.product.name}</span>
                        <div className="text-xs text-stone-500">Lote <Link className="underline" href={`/stock/lote/${i.lot.id}`}>{i.lot.lotNumber}</Link> · cad. {fDate(i.lot.expiresAt)}</div>
                        {i.expiredAtAdministration && <div className="text-xs text-red-700" data-testid="expired-at-administration">Lote caducado en la fecha de la inyección: documéntalo como incidente</div>}
                        {voided && (
                          <div className="text-xs text-red-700" data-testid="injection-voided">
                            Anulada el {fDate(voided.createdAt)} por {voided.voidedBy.name}: {voided.reasons.map((r) => INJECTION_FIX_LABEL[r as CorrectionReason | VoidReason] ?? r).join(", ")}
                            {voided.late && " · corrección tardía"}
                            {voided.replacement && <> · <a className="underline" href={`#iny-${voided.replacement.id}`}>registro bueno (lote {voided.replacement.lot.lotNumber})</a></>}
                            <div className="text-stone-500">{voided.detail}</div>
                          </div>
                        )}
                        {i.correctsId && <div className="text-xs text-stone-500" id={`iny-${i.id}`}>Corrige un registro anterior</div>}
                        {i.wrongPatientOf && <div className="text-xs text-stone-500" id={`iny-${i.id}`}>Anotada primero en otra ficha por error</div>}
                      </td>
                      <td className={voided ? "line-through" : undefined}>{i.zone}</td>
                      <td className={voided ? "line-through" : undefined}>{i.quantity.toString()} {UNIT_LABEL[i.lot.product.unit]}</td>
                      <td className="text-stone-500">
                        {i.practitioner.name}{i.supervisingDoctor ? <div className="text-xs">bajo supervisión de {i.supervisingDoctor.name}</div> : null}
                        {canFix && (
                          <details className="mt-1 text-stone-800" data-testid="fix-injection">
                            <summary className="cursor-pointer text-xs text-brand-700 underline">Corregir</summary>
                            <form action={fixInjection} className="mt-2 grid gap-2 text-sm">
                              <input type="hidden" name="id" value={id} /><input type="hidden" name="injectionId" value={i.id} />
                              <p className="text-xs text-stone-500">Se corrige lo que se anotó, no el tratamiento. El registro actual queda tachado y se anota el bueno con la misma fecha, consentimiento y profesional.</p>
                              <fieldset className="flex flex-wrap gap-3 text-xs">
                                <legend className="sr-only">Qué estaba mal</legend>
                                {CORRECTION_REASONS.map((r) => <label key={r} className="flex items-center gap-1"><input type="checkbox" name="reasons" value={r} /> {INJECTION_FIX_LABEL[r]}</label>)}
                              </fieldset>
                              <select name="lotId" className="input" defaultValue={i.lot.id} aria-label="Lote correcto">
                                <option value={i.lot.id}>{i.lot.product.name} · {i.lot.lotNumber} (el anotado)</option>
                                {lots.filter((l) => l.id !== i.lot.id).map((l) => <option key={l.id} value={l.id}>{l.product.name} · {l.lotNumber} (quedan {l.quantity.toString()}, cad. {fDate(l.expiresAt)})</option>)}
                              </select>
                              <input name="zone" defaultValue={i.zone} className="input" aria-label="Zona correcta" required />
                              <input name="quantity" defaultValue={i.quantity.toString()} inputMode="decimal" className="input" aria-label="Dosis correcta" required />
                              <textarea name="detail" rows={2} className="input" placeholder="Qué pasó (mín. 10 caracteres)" required minLength={10} />
                              {billed && <p className="text-xs text-amber-800" data-testid="fix-billed">Esta cita ya tiene una factura emitida: revisa si hace falta un documento de corrección (abono). La factura no cambia sola.</p>}
                              <button className="btn-secondary text-xs">Guardar corrección</button>
                            </form>
                          </details>
                        )}
                        {canAnnul && (
                          <details className="mt-1 text-stone-800" data-testid="annul-injection">
                            <summary className="cursor-pointer text-xs text-red-700 underline">Anular (solo médico)</summary>
                            <form action={annulInjection} className="mt-2 grid gap-2 text-sm">
                              <input type="hidden" name="id" value={id} /><input type="hidden" name="injectionId" value={i.id} />
                              <p className="text-xs text-stone-500">Sin registro bueno en esta ficha. Si la inyección sí se puso, una retirada del lote dejaría de encontrar a esta paciente: anula solo si es seguro.</p>
                              <select name="reason" className="input" required aria-label="Motivo de la anulación">
                                <option value="">Motivo…</option>
                                {VOID_REASONS.map((r) => <option key={r} value={r}>{INJECTION_FIX_LABEL[r]}</option>)}
                              </select>
                              <textarea name="detail" rows={2} className="input" placeholder="Qué pasó (mín. 10 caracteres)" required minLength={10} />
                              <div className="rounded border border-stone-200 p-2 text-xs">
                                <p className="mb-1">Solo si es «anotada en otra paciente»: elige la paciente correcta para anotarla allí con la misma fecha.</p>
                                <PatientPicker label="Paciente correcta (opcional)" />
                                <label className="mt-1 flex items-center gap-2"><input type="checkbox" name="warningsReviewed" /> He revisado la anamnesis, las alergias y la medicación de la paciente correcta</label>
                              </div>
                              {billed && <p className="text-xs text-amber-800">Esta cita ya tiene una factura emitida: revisa si hace falta un documento de corrección (abono).</p>}
                              <button className="btn-secondary text-xs">Anular</button>
                            </form>
                          </details>
                        )}
                        {canMove && (
                          <details className="mt-1 text-stone-800" data-testid="move-injection">
                            <summary className="cursor-pointer text-xs text-brand-700 underline">Anotarla en la paciente correcta</summary>
                            <form action={annulInjection} className="mt-2 grid gap-2 text-sm">
                              <input type="hidden" name="id" value={id} /><input type="hidden" name="injectionId" value={i.id} />
                              <input type="hidden" name="reason" value="PACIENTE_EQUIVOCADA" />
                              <PatientPicker label="Paciente correcta" />
                              <textarea name="detail" rows={2} className="input" placeholder="Qué pasó (mín. 10 caracteres)" required minLength={10} />
                              <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="warningsReviewed" required /> He revisado la anamnesis, las alergias y la medicación de la paciente correcta</label>
                              <button className="btn-secondary text-xs">Anotar en esa ficha</button>
                            </form>
                          </details>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {record.injections.length === 0 && <p className="text-sm text-stone-500">Sin registros.</p>}
            {injects && injectionBlocked.length > 0 && <BlockedAction action="Registrar una inyección" failures={injectionBlocked} />}
            {injects && injectionBlocked.length === 0 && (
              <form action={inject} className="mt-4 grid gap-2 md:grid-cols-5">
                <input type="hidden" name="id" value={id} />
                {/* En qué consentimiento se basa: el médico decide si vuelve a informar. */}
                <div className="md:col-span-5 text-sm" data-testid="valid-consents">
                  {validConsents.length === 0 ? (
                    <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">Sin consentimiento de tratamiento vigente: la paciente tiene que firmarlo antes (sección Consentimientos).</p>
                  ) : (
                    <ul className="text-stone-600">
                      {validConsents.map((c) => (
                        <li key={c.id}>Consentimiento «{c.title}» (v{c.version}) firmado el {fDate(c.signedAt)}, vale hasta el {fDate(c.expiresAt)}{c.productIds.length ? ` · ${c.productIds.map((pid) => productName.get(pid) ?? "otro producto").join(", ")}` : ""}</li>
                      ))}
                    </ul>
                  )}
                </div>
                {/* Reproduce lo anotado, sin interpretarlo; la casilla es un acuse de lectura. */}
                <div className="md:col-span-5 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900" data-testid="injection-warnings">
                  <b>Antes de inyectar, revisa:</b>
                  <ul className="ml-4 list-disc">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>
                  <label className="mt-1 flex items-center gap-2"><input type="checkbox" name="warningsReviewed" required /> He revisado la anamnesis, las alergias y la medicación</label>
                </div>
                <select name="lotId" className="input md:col-span-2" required>
                  <option value="">Producto y lote…</option>
                  {lots.map((l) => <option key={l.id} value={l.id}>{l.product.name} · {l.lotNumber} (quedan {l.quantity.toString()}, cad. {fDate(l.expiresAt)})</option>)}
                </select>
                <input name="zone" placeholder="Zona" className="input" required />
                <input name="quantity" placeholder="Dosis" inputMode="decimal" className="input" required />
                {!isPhysician(ctx) && (
                  <select name="supervisingDoctorId" className="input md:col-span-2" required aria-label="Médico responsable">
                    <option value="">Médico responsable (delegación)…</option>
                    {doctors.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                )}
                <select name="appointmentId" className="input">
                  <option value="">Sin cita</option>
                  {todayAppts.map((a) => <option key={a.id} value={a.id}>Cita de hoy: {a.service.name}</option>)}
                </select>
                <button className="btn md:col-span-5">Registrar punto de inyección</button>
              </form>
            )}
          </section>
        )}

        {/* Notas de tratamiento de la esteticista (ronda de pruebas 10) */}
        {!clinical && can(ctx, "treatment.note") && (
          <section className="card" data-testid="treatment-notes">
            <h2 className="h2">Notas de tratamiento</h2>
            <p className="mb-2 text-xs text-stone-500">Lo que hiciste y cómo fue (producto, parámetros, reacción de la piel). Las ve también el equipo médico. La historia clínica y la anamnesis solo las ve el personal sanitario: si algo te preocupa, avisa al médico.</p>
            {!treatmentR.ok ? <BlockError what="Las notas de tratamiento" failures={failed(treatmentR)} /> : (
              <div className="space-y-3">
                {valueOr(treatmentR, []).length === 0 && <p className="text-sm text-stone-500">Todavía no hay notas de tratamiento.</p>}
                {valueOr(treatmentR, []).map((n) => (
                  <div key={n.id} className="rounded-lg border border-stone-200 p-3 text-sm">
                    <div className="mb-1 flex justify-between text-xs text-stone-500">
                      <span>{fDateTime(n.createdAt)} · {n.author.name}</span>
                      {n.signedAt ? <span className="text-emerald-700">Bloqueada {fDateTime(n.signedAt)}</span> : <span className="text-amber-700">Sin bloquear</span>}
                    </div>
                    <p className="whitespace-pre-wrap">{n.body}</p>
                    {!n.signedAt && n.authorId === user.id && (
                      <form action={signTreatment} className="mt-2">
                        <input type="hidden" name="id" value={id} /><input type="hidden" name="noteId" value={n.id} />
                        <button className="btn-secondary text-xs">Bloquear (ya no se podrá cambiar)</button>
                      </form>
                    )}
                  </div>
                ))}
              </div>
            )}
            <form action={addTreatmentNote} className="mt-4 space-y-2">
              <input type="hidden" name="id" value={id} />
              <textarea name="body" rows={3} className="input" placeholder="Nueva nota de tratamiento…" required maxLength={10000} />
              <div className="flex gap-2">
                <select name="appointmentId" className="input">
                  <option value="">Sin cita</option>
                  {todayAppts.map((a) => <option key={a.id} value={a.id}>Cita de hoy: {a.service.name}</option>)}
                </select>
                <button className="btn">Guardar nota</button>
              </div>
            </form>
          </section>
        )}

        {/* Notas médicas */}
        {record && (
          <section className="card">
            <h2 className="h2">Notas clínicas</h2>
            <div className="space-y-3">
              {record.notes.map((n) => (
                <div key={n.id} className="rounded-lg border border-stone-200 p-3 text-sm">
                  <div className="mb-1 flex justify-between text-xs text-stone-500">
                    <span>{fDateTime(n.createdAt)} · {n.author.name}{n.kind === "TREATMENT" && <span className="ml-1 rounded bg-stone-100 px-1" data-testid="note-kind-treatment">nota de tratamiento (esteticista)</span>}</span>
                    {n.signedAt ? <span className="text-emerald-700">Firmada {fDateTime(n.signedAt)}</span> : <span className="text-amber-700">Sin firmar</span>}
                  </div>
                  <p className="whitespace-pre-wrap">{n.body}</p>
                  {!n.signedAt && n.authorId === user.id && can(ctx, "clinical.sign") && (
                    <form action={sign} className="mt-2">
                      <input type="hidden" name="id" value={id} /><input type="hidden" name="noteId" value={n.id} />
                      <button className="btn-secondary text-xs">Firmar y bloquear</button>
                    </form>
                  )}
                </div>
              ))}
            </div>
            {can(ctx, "clinical.edit") && (
              <form action={addNote} className="mt-4 space-y-2">
                <input type="hidden" name="id" value={id} />
                <textarea name="body" rows={3} className="input" placeholder="Nueva nota clínica…" required />
                <div className="flex gap-2">
                  <select name="appointmentId" className="input">
                    <option value="">Sin cita</option>
                    {todayAppts.map((a) => <option key={a.id} value={a.id}>Cita de hoy: {a.service.name}</option>)}
                  </select>
                  <button className="btn">Guardar nota</button>
                </div>
              </form>
            )}
          </section>
        )}

        {/* Fotos clínicas */}
        {clinical && (
          <section className="card xl:col-span-2">
            <h2 className="h2">Fotos clínicas</h2>
            {!photosR.ok && <BlockError what="La galería de fotos" failures={failed(photosR)} />}
            {photoConsentR.ok && !photoConsent && <p data-testid="photo-consent-missing" className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">Sin consentimiento para fotos clínicas: la paciente tiene que firmar el consentimiento «fotos clínicas» en la tablet (sección Consentimientos).</p>}
            {photoZones.map((zone) => (
              <div key={zone} className="mb-4">
                <div className="mb-1 text-xs font-medium uppercase tracking-wide text-stone-500">{zone}</div>
                <div className="flex gap-3 overflow-x-auto pb-2">
                  {photos.filter((ph) => (ph.zone ?? "Sin zona") === zone).sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime()).map((ph) => (
                    <figure key={ph.id} className="w-48 shrink-0">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <a href={`/fotos/${ph.id}`} target="_blank"><img src={`/fotos/${ph.id}`} alt={`${PHOTO_KIND[ph.kind]} ${zone}`} className="h-48 w-48 rounded-lg border border-stone-200 object-cover" loading="lazy" /></a>
                      <figcaption className="mt-1 text-xs text-stone-600"><b>{PHOTO_KIND[ph.kind]}</b> · {fDate(ph.takenAt)}{ph.note ? ` · ${ph.note}` : ""}</figcaption>
                      {can(ctx, "clinical.edit") && (
                        <details className="text-xs text-stone-500"><summary className="cursor-pointer">Retirar</summary>
                          <form action={retract} className="mt-1 flex gap-1"><input type="hidden" name="id" value={id} /><input type="hidden" name="photoId" value={ph.id} /><select name="reason" required defaultValue="" className="input py-0.5 text-xs"><option value="" disabled>Motivo</option>{Object.entries(RETRACT_REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select><button className="underline">OK</button></form>
                        </details>
                      )}
                    </figure>
                  ))}
                </div>
              </div>
            ))}
            {photosR.ok && photos.length === 0 && <p className="text-sm text-stone-500">Sin fotos.</p>}
            {can(ctx, "clinical.edit") && photoUploadBlocked.length > 0 && <BlockedAction action="Subir fotos" failures={photoUploadBlocked} />}
            {isPhysician(ctx) && <Link href={`/pacientes/${id}/fotos-retiradas`} className="text-xs text-stone-500 underline">Fotos retiradas</Link>}
            {can(ctx, "clinical.edit") && photoConsent && (
              <form action={photo} className="mt-2 grid gap-2 md:grid-cols-6">
                <input type="hidden" name="id" value={id} />
                <input type="file" name="photo" accept="image/jpeg,image/png,image/webp" capture="environment" className="input md:col-span-2" required />
                <select name="kind" className="input">{Object.entries(PHOTO_KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
                <input name="zone" placeholder="Zona (p. ej. labios)" className="input" />
                <input name="note" placeholder="Nota" className="input" />
                <select name="appointmentId" className="input">
                  <option value="">Sin cita</option>
                  {todayAppts.map((a) => <option key={a.id} value={a.id}>Cita de hoy: {a.service.name}</option>)}
                </select>
                <button className="btn md:col-span-6">Guardar foto (se cifra y se le quitan los metadatos)</button>
              </form>
            )}
          </section>
        )}

        {!holdR.ok && (
          <section className="card">
            <h2 className="h2">Bloqueo legal</h2>
            <BlockError what="El estado del bloqueo legal" failures={failed(holdR)} />
          </section>
        )}
        {hold && (
          <section className="card border-amber-300 bg-amber-50" data-testid="legal-hold">
            <h2 className="h2">Bloqueo legal activo</h2>
            <p className="text-sm text-amber-900">
              Desde el {fDate(hold.createdAt)} ({hold.reason === "CLAIM" ? "reclamación o seguro de responsabilidad" : "requerimiento judicial o de una autoridad"}).
              Mientras esté activo no se destruye nada de esta paciente, aunque venza el plazo de conservación.
            </p>
            <form action={releaseHold} className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              <input type="hidden" name="id" value={id} />
              <label className="flex items-center gap-1"><input type="checkbox" name="confirm" required /> La reclamación o el requerimiento está cerrado</label>
              <button className="btn-secondary">Levantar el bloqueo</button>
            </form>
          </section>
        )}

        {/* Consentimientos (solo edición médica) */}
        {medical && <section className="card">
          <h2 className="h2">Consentimientos</h2>
          {record ? (
            <ul className="space-y-2 text-sm">
              {record.consents.map((c) => (
                <li key={c.id} className="flex items-center justify-between rounded-lg border border-stone-200 px-3 py-2">
                  <span>
                    {c.template.title} <span className="text-xs text-stone-500">firmado por {c.signedByName}, {fDateTime(c.signedAt)}{c.hasSignature ? " · con firma" : ""}{c.informedBy ? ` · informó ${c.informedBy.name}` : ""}</span>
                    {c.revokedAt && <span className="badge ml-2 bg-red-100 text-red-800">Revocado</span>}
                  </span>
                  {!c.revokedAt && (
                    <form action={revoke} className="flex items-center gap-2 text-xs text-stone-500"><input type="hidden" name="id" value={id} /><input type="hidden" name="consentId" value={c.id} /><label className="flex items-center gap-1"><input type="checkbox" name="confirm" required /> Revocar (no se puede deshacer)</label><button className="underline">Confirmar</button></form>
                  )}
                </li>
              ))}
              {record.consents.length === 0 && <li className="text-stone-500">Ninguno firmado.</li>}
            </ul>
          ) : clinical ? <BlockError what="La lista de consentimientos" failures={failed(recordR)} /> : <p className="text-sm text-stone-500">El detalle de consentimientos lo ve el personal clínico.</p>}
          {can(ctx, "consent.collect") && consentBlocked.length > 0 && <BlockedAction action="Recoger un consentimiento" failures={consentBlocked} />}
          {can(ctx, "consent.collect") && consentBlocked.length === 0 && templates.length > 0 && (
            <div className="mt-4 space-y-2">
              <div className="flex flex-wrap gap-2 text-sm">
                <span className="text-stone-600">Firmar:</span>
                {templates.map((t) => (
                  <Link key={t.id} href={`/pacientes/${id}?consentimiento=${t.id}#firma`} className={t.id === toSign?.id ? "font-semibold underline" : "underline"}>{t.title}</Link>
                ))}
              </div>
              {toSign && (
                <form action={consent} id="firma" className="space-y-2">
                  <input type="hidden" name="id" value={id} />
                  <input type="hidden" name="templateId" value={toSign.id} />
                  <input type="hidden" name="shownSha256" value={sha256(consentText(toSign))} />
                  {/* El texto entero, a la vista, antes de firmar. */}
                  <div data-testid="consent-text" className="whitespace-pre-wrap rounded-lg border border-stone-200 bg-stone-50 p-3 text-sm"><b>{toSign.title} (v{toSign.version})</b>{"\n\n"}{toSign.body}</div>
                  {toSign.kind === "TREATMENT" && (
                    <select name="informedById" className="input" required defaultValue={isPhysician(ctx) ? ctx.userId : ""} aria-label="Médico que ha informado">
                      <option value="">Médico que ha informado a la paciente…</option>
                      {doctors.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                  )}
                  <input name="signedByName" placeholder="Nombre de quien firma" defaultValue={`${p.firstName} ${p.lastName}`} className="input" required />
                  <SignaturePad name="signature" />
                  <button className="btn">Registrar consentimiento firmado</button>
                </form>
              )}
            </div>
          )}
        </section>}

        {/* Anamnesis */}
        {clinical && (
          <section className="card">
            <h2 className="h2">Anamnesis {last && <span className="text-xs font-normal text-stone-500">versión {last.version}, {fDate(last.createdAt)}</span>}</h2>
            {/* Si no se ha cargado, NO se ofrece el formulario: guardarlo vacío crearía una versión en blanco. */}
            {!anamnesesR.ok ? <BlockError what="La anamnesis" failures={failed(anamnesesR)} /> : (
            <form action={saveAnamnesis} className="space-y-2">
              <input type="hidden" name="id" value={id} />
              <input type="hidden" name="baseVersion" value={last?.version ?? 0} />
              {ANAMNESIS_QUESTIONS.map((q) => (
                <div key={q.key}>
                  <label className="label">{q.label}</label>
                  <input name={q.key} defaultValue={String(last?.data[q.key] ?? "")} className="input" disabled={!can(ctx, "clinical.edit")} />
                </div>
              ))}
              {can(ctx, "clinical.edit") && <button className="btn">Guardar como nueva versión</button>}
            </form>
            )}
            {anamneses.length > 1 && <p className="mt-2 text-xs text-stone-500">{anamneses.length - 1} versiones anteriores guardadas.</p>}
          </section>
        )}

        {/* Datos */}
        <section className="card">
          <h2 className="h2">{medical ? "Datos personales y seguro" : "Datos personales"}</h2>
          <form action={saveData} className="grid gap-2 md:grid-cols-2">
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="version" value={p.version} />
            <Field label="Nombre" name="firstName" v={p.firstName} />
            <Field label="Apellidos" name="lastName" v={p.lastName} />
            <Field label="Nacimiento" name="birthDate" type="date" v={p.birthDate ? isoDay(p.birthDate) : ""} />
            <Field label="Sexo" name="sex" v={p.sex} />
            <Field label="Móvil" name="phone" v={p.phone} />
            <Field label="Email" name="email" v={p.email} />
            {/* Dirección para la factura y la QR-factura: completa o vacía. */}
            <Field label="Calle" name="street" v={p.street} />
            <Field label="Número" name="houseNumber" v={p.houseNumber} />
            <Field label="Código postal" name="postalCode" v={p.postalCode} />
            <Field label="Población" name="town" v={p.town} />
            <Field label="País (CH, DE, FR…)" name="country" v={p.country} />
            {medical && (
              <div className="group md:col-span-2 space-y-2 rounded-lg border border-stone-200 p-3">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="basicInsurance" defaultChecked={p.basicInsurance} /> Se le facturan actos al seguro básico (TARDOC)
                </label>
                <p className="text-xs text-stone-500">Solo entonces se piden caja, nº de asegurado y AVS (la ley solo permite usar el AVS para facturar a la caja). Al desmarcarla se borran.</p>
                {/* Los campos aparecen en cuanto se marca la casilla (sin guardar antes). Si está desmarcada al guardar,
                    el servidor los borra igualmente: lo que se escriba aquí nunca se guarda sin seguro básico. */}
                {(
                  <div className="hidden gap-2 group-has-[input[name=basicInsurance]:checked]:grid md:grid-cols-3" data-testid="insurance-fields">
                    <Field label="Caja de seguro" name="insurer" v={p.insurer} />
                    <Field label="Nº de asegurado" name="insuranceNumber" v={p.insuranceNumber} />
                    <Field label="Nº AVS" name="ahvNumber" v={p.ahvNumber} />
                  </div>
                )}
              </div>
            )}
            {can(ctx, "clinical.edit") && <div className="md:col-span-2"><Field label="Alertas médicas" name="alerts" v={p.alerts} /></div>}
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="marketingConsent" defaultChecked={p.marketingConsent} /> Acepta comunicaciones</label>
            {can(ctx, "patient.edit") && <button className="btn md:col-span-2">Guardar datos</button>}
          </form>
        </section>

        {/* Citas y facturas */}
        <section className="card">
          <h2 className="h2">Citas</h2>
          {!apptsR.ok && <BlockError what="La lista de citas" failures={failed(apptsR)} />}
          <table className="table">
            <tbody>
              {appts.map((a) => (
                <tr key={a.id}><td>{fDateTime(a.startsAt)}</td><td>{a.service.name}{a.notes && <div data-testid="appointment-note" className="text-xs text-stone-500">{a.notes}</div>}</td><td className="text-stone-500">{a.practitioner.name}</td><td>{STATUS_LABEL[a.status]}</td></tr>
              ))}
            </tbody>
          </table>
          {apptsR.ok && appts.length === 0 && <p className="text-sm text-stone-500">Sin citas.</p>}
          {!invoicesR.ok && <><h2 className="h2 mt-6">Facturas</h2><BlockError what="La lista de facturas" failures={failed(invoicesR)} /></>}
          {invoices.length > 0 && (
            <>
              <h2 className="h2 mt-6">Facturas</h2>
              <table className="table">
                <tbody>
                  {invoices.map((i) => (
                    <tr key={i.id}><td><Link className="text-brand-700 underline" href={`/caja/${i.id}`}>{i.number ?? "Borrador"}</Link></td><td>{fDate(i.issuedAt ?? i.createdAt)}</td><td>{chf(i.totalRappen)}</td><td>{STATUS_LABEL[i.status] ?? i.status}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function Field({ label, name, v, type = "text" }: { label: string; name: string; v?: string | null; type?: string }) {
  return (
    <div>
      <label className="label">{label}</label>
      <input name={name} type={type} defaultValue={v ?? ""} className="input" />
    </div>
  );
}
