import Link from "next/link";
import type { PaymentMethod } from "@prisma/client";
import { requireCtx } from "@/lib/session";
import { orNotFound } from "@/lib/pages";
import { addLine, cancelInvoice, creditInvoice, getInvoice, issueInvoice, listProviders, registerPayment, removeLine, setInvoiceLanguage, setInvoiceService } from "@/modules/billing";
import { INVOICE_LANGUAGE_LABEL, INVOICE_LANGUAGES, invoiceLanguage, isInvoiceLanguage } from "@/lib/clinic";
import { can } from "@/lib/rbac";
import { runOnce, str, optStr } from "@/lib/actions";
import { chf, parseChf, parseDiscountPercent, vatLabel } from "@/lib/money";
import { fDate, isoDay, METHOD_LABEL, STATUS_LABEL } from "@/lib/format";
import { Flash } from "@/components/flash";
import { PrintButton } from "@/components/print-button";
import { ConfirmSubmit } from "@/components/confirm-submit";
import { EDITION_INFO } from "@/lib/edition";
import { PrintedInvoice, type Creditor, type Debtor } from "./printed-invoice";

const back = (id: string) => `/caja/${id}`;

async function add(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () =>
    addLine(ctx, id, {
      description: str(form, "description"), quantity: Number(str(form, "quantity").replace(",", ".") || 1),
      unitPriceRappen: parseChf(str(form, "price")), vatRateBp: Number(str(form, "vat")), tardocCode: optStr(form, "tardocCode"),
      kind: form.get("kind") === "PRODUCT" ? "PRODUCT" : "SERVICE", curative: form.get("curative") === "on",
      discountBp: parseDiscountPercent(str(form, "discount")),
    }),
  );
}
async function service(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  const id = str(form, "id");
  await runOnce(form, ctx, back(id), () => setInvoiceService(ctx, id, { serviceDate: str(form, "serviceDate"), providerId: optStr(form, "providerId") }));
}
async function language(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  const id = str(form, "id");
  const lang = optStr(form, "language");
  await runOnce(form, ctx, back(id), () => setInvoiceLanguage(ctx, id, isInvoiceLanguage(lang) ? lang : null));
}
async function remove(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  await runOnce(form, ctx, back(str(form, "id")), () => removeLine(ctx, str(form, "id"), str(form, "lineId")));
}
async function issue(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  await runOnce(form, ctx, back(str(form, "id")), () => issueInvoice(ctx, str(form, "id")));
}
async function pay(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  await runOnce(form, ctx, back(str(form, "id")), () => registerPayment(ctx, str(form, "id"), str(form, "method") as PaymentMethod, parseChf(str(form, "amount"))));
}
async function credit(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.credit");
  const id = str(form, "id");
  const all = form.get("all") === "on";
  const lines = all ? ("ALL" as const) : form.getAll("lineId").map((v) => {
    const lineId = String(v);
    const raw = String(form.get(`q_${lineId}`) ?? "").trim().replace(",", ".");
    return { invoiceLineId: lineId, quantity: raw === "" ? 0 : Number(raw) };
  });
  const method = optStr(form, "refundMethod");
  await runOnce(form, ctx, back(id), () => creditInvoice(ctx, id, { lines, reason: str(form, "reason"), refundMethod: (method as PaymentMethod | null) ?? null }));
}
async function cancel(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  await runOnce(form, ctx, back(str(form, "id")), () => cancelInvoice(ctx, str(form, "id"), str(form, "reason")));
}

export default async function InvoicePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("billing.view");
  const { id } = await params;
  const sp = await searchParams;
  const inv = await orNotFound(getInvoice(ctx, id));
  const edit = can(ctx, "billing.edit");
  const medical = ctx.edition === "MEDICAL";
  const T = EDITION_INFO[ctx.edition];
  const vatRegistered = inv.clinic.vatRegistered;
  const providers = edit && inv.status === "DRAFT" && !inv.appointmentId ? await listProviders(ctx) : [];
  const { paid, credited, refunded, due } = inv.balance;
  const creditable = can(ctx, "billing.credit") && (inv.status === "ISSUED" || inv.status === "PAID") && inv.billingType === "PRIVATE";
  // Emitida: se muestra lo copiado al emitir (inmutable). Borrador: lo que hay ahora en la ficha.
  const creditor = inv.creditorSnapshot as unknown as Creditor | null;
  const debtor = inv.debtorSnapshot as unknown as Debtor | null;
  const p = inv.patient;
  const liveAddress = [[p.street, p.houseNumber].filter(Boolean).join(" "), [p.postalCode, p.town].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const shownAddress = debtor ? (debtor.address ? `${[debtor.address.street, debtor.address.houseNumber].filter(Boolean).join(" ")}, ${debtor.address.postalCode} ${debtor.address.town}` : "") : liveAddress;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div className="no-print"><Flash sp={sp} /></div>
      <div className="no-print flex items-center justify-between">
        <Link href="/caja" className="text-sm text-stone-500 underline">← Caja</Link>
        <div className="flex gap-2">
          <span className="badge bg-stone-100 text-stone-700">{STATUS_LABEL[inv.status]}</span>
          {inv.status !== "DRAFT" && <PrintButton />}
          {inv.status === "CANCELLED" && inv.cancelReason && <span className="no-print text-xs text-stone-500">Motivo de la anulación: {inv.cancelReason}</span>}
        </div>
      </div>

      <section className={`card space-y-6 ${creditor ? "no-print" : ""}`}>
        <div className="flex justify-between">
          <div>
            <div className="text-lg font-semibold">{inv.clinic.name}</div>
            {inv.clinic.vatNumber && <div className="text-xs text-stone-500">{inv.clinic.vatNumber}</div>}
          </div>
          <div className="text-right text-sm">
            <div className="text-lg font-semibold">{inv.billingType === "TARDOC" ? "Factura TARDOC" : "Factura"} {inv.number ?? "(borrador)"}</div>
            <div>{fDate(inv.issuedAt ?? inv.createdAt)}</div>
            {inv.externalRef && <div className="text-xs text-stone-500">Ref. envío: {inv.externalRef}</div>}
            {inv.dueAt && <div className="text-xs text-stone-500" data-testid="due-date">Vence el {fDate(inv.dueAt)}</div>}
          </div>
        </div>
        <div className="text-sm">
          <div className="font-medium">{inv.patient.firstName} {inv.patient.lastName}</div>
          <div className="text-stone-600">{shownAddress || <span className="text-amber-700">Sin dirección (obligatoria en facturas de más de 400 CHF)</span>}</div>
          {inv.billingType === "TARDOC" && <div className="text-stone-600">Caja: {inv.status === "DRAFT" ? (inv.patient.insurer ?? "falta") : inv.billedInsurer}</div>}
          <div className="text-stone-500" data-testid="service-line">
            {inv.serviceDate ? <>{T.service} del {fDate(inv.serviceDate)}</> : <span className="text-amber-700">{T.service}: sin fecha (al emitir se pondrá la de hoy)</span>}
            {inv.provider ? <> · lo hizo {inv.provider.name}</> : <> · <span className="text-amber-700">sin profesional indicado</span></>}
          </div>
        </div>
        <table className="table">
          <thead><tr><th>Concepto</th><th>Cant.</th><th>Precio</th><th>IVA</th><th className="text-right">Importe</th>{inv.status === "DRAFT" && edit && <th className="no-print" />}</tr></thead>
          <tbody>
            {inv.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.description}{l.tardocCode && <div className="text-xs text-stone-500">TARDOC {l.tardocCode}</div>}
                  {l.discountBp > 0 && <div className="text-xs text-stone-500" data-testid="line-discount">Descuento {vatLabel(l.discountBp)}</div>}
                  {(l.kind === "PRODUCT" || l.curative) && <div className="no-print text-xs text-stone-500">{l.kind === "PRODUCT" ? "Producto" : "Asistencia sanitaria curativa"}</div>}</td>
                <td>{l.quantity.toString()}</td>
                <td>{chf(l.unitPriceRappen)}</td>
                <td>{vatLabel(l.vatRateBp)}</td>
                <td className="text-right">{chf(l.lineTotalRappen)}</td>
                {inv.status === "DRAFT" && edit && (
                  <td className="no-print"><form action={remove}><input type="hidden" name="id" value={id} /><input type="hidden" name="lineId" value={l.id} /><button className="text-xs text-red-700 underline">Quitar</button></form></td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="ml-auto w-64 space-y-1 text-sm">
          <Row k="Subtotal" v={chf(inv.subtotalRappen)} />
          {inv.totals.vatBreakdown.filter((b) => b.rateBp > 0).map((b) => <Row key={b.rateBp} k={`IVA ${vatLabel(b.rateBp)} s/ ${chf(b.netRappen)}`} v={chf(b.vatRappen)} />)}
          <Row k="Total (redondeado a 5 cts.)" v={chf(inv.totalRappen)} bold />
          {credited > 0 && <Row k="Abonado" v={`− ${chf(credited)}`} />}
          {paid > 0 && <Row k="Cobrado" v={chf(paid)} />}
          {refunded > 0 && <Row k="Devuelto" v={`− ${chf(refunded)}`} />}
          {inv.status === "ISSUED" && <Row k="Pendiente" v={chf(due)} bold />}
        </div>
        {inv.creditNotes.length > 0 && (
          <div className="text-sm" data-testid="credit-notes">
            <div className="font-medium">Abonos</div>
            <ul className="list-disc pl-5">
              {inv.creditNotes.map((c) => (
                <li key={c.id}>
                  <Link className="text-brand-700 underline" href={`/caja/${id}/abono/${c.id}`}>{c.number}</Link> del {fDate(c.issuedAt)}: {chf(c.totalRappen)}
                  {c.refundRappen > 0 && c.refundMethod && <> · devuelto {chf(c.refundRappen)} ({METHOD_LABEL[c.refundMethod]})</>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {inv.payments.length > 0 && (
          <div className="text-xs text-stone-500">Cobros: {inv.payments.map((p) => `${METHOD_LABEL[p.method]} ${chf(p.amountRappen)} (${fDate(p.receivedAt)})`).join(" · ")}</div>
        )}
      </section>

      {/* Documento para la paciente (solo al imprimir): factura en el idioma del cantón y QR-factura. */}
      {creditor && debtor && inv.number && inv.issuedAt && inv.dueAt && inv.paymentReference && (
        <>
          <style>{"@media print { @page { size: A4; margin: 0; } }"}</style>
          <PrintedInvoice
            number={inv.number} issuedAt={inv.issuedAt} dueAt={inv.dueAt} reference={inv.paymentReference}
            creditor={creditor} debtor={debtor} serviceDate={inv.serviceDate ?? inv.issuedAt} cancelled={inv.status === "CANCELLED"}
            lines={inv.lines.map((l) => ({ ...l, quantity: l.quantity.toString() }))}
            subtotalRappen={inv.subtotalRappen} vatBreakdown={inv.totals.vatBreakdown} totalRappen={inv.totalRappen}
            payableRappen={inv.status === "ISSUED" && due > 0 ? due : null}
          />
        </>
      )}

      {edit && inv.status === "DRAFT" && (
        <div className="no-print space-y-4">
          {!inv.appointmentId && (
            <form action={service} className="card grid gap-2 md:grid-cols-6" data-testid="service-form">
              <h2 className="h2 md:col-span-6">{T.service}</h2>
              <input type="hidden" name="id" value={id} />
              <label className="text-sm md:col-span-2">Fecha del {T.service.toLowerCase()}
                <input type="date" name="serviceDate" className="input" defaultValue={inv.serviceDate ? inv.serviceDate.toISOString().slice(0, 10) : isoDay(new Date())} max={isoDay(new Date())} required />
              </label>
              <label className="text-sm md:col-span-3">Lo hizo
                <select name="providerId" className="input" defaultValue={inv.providerId ?? ""}>
                  <option value="">(solo venta de productos: sin profesional)</option>
                  {providers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              </label>
              <button className="btn self-end">Guardar</button>
              {medical && vatRegistered && <p className="text-xs text-stone-500 md:col-span-6">Un tratamiento estético solo va sin IVA si lo hace el médico en persona; si lo hace enfermería o una esteticista lleva el 8,1 %.</p>}
            </form>
          )}
          <form action={add} className="card grid gap-2 md:grid-cols-6">
            <h2 className="h2 md:col-span-6">Añadir línea</h2>
            <input type="hidden" name="id" value={id} />
            <input name="description" placeholder={`Concepto (${T.service.toLowerCase()}, producto…)`} className="input md:col-span-3" required />
            <input name="quantity" placeholder="Cant." defaultValue="1" className="input" />
            <input name="price" placeholder="Precio CHF" className="input" required />
            {inv.billingType !== "TARDOC" && <input name="discount" placeholder="Descuento %" inputMode="decimal" className="input" aria-label="Descuento en %" />}
            <select name="kind" className="input md:col-span-2" defaultValue="SERVICE" aria-label="Tipo de línea">
              <option value="SERVICE">{T.service}</option>
              <option value="PRODUCT">Venta de producto</option>
            </select>
            {vatRegistered ? (
              <select name="vat" className="input" defaultValue={inv.billingType === "TARDOC" ? "0" : "810"}>
                <option value="810">IVA 8,1 %</option><option value="260">IVA 2,6 %</option>
                <option value="0">{medical ? "Sin IVA (tratamiento médico)" : "Sin IVA"}</option>
              </select>
            ) : (
              <><input type="hidden" name="vat" value="0" /><span className="self-center text-xs text-stone-500" data-testid="no-vat">Sin IVA (no sujeto)</span></>
            )}
            {medical && vatRegistered && inv.billingType === "PRIVATE" && (
              <label className="flex items-start gap-2 text-sm md:col-span-6">
                <input type="checkbox" name="curative" className="mt-1" />
                <span>Asistencia sanitaria curativa (no estética). <span className="text-xs text-stone-500">Solo para una línea sin IVA hecha por enfermería: lo estético de enfermería y los productos llevan IVA.</span></span>
              </label>
            )}
            {inv.billingType === "TARDOC" && <input name="tardocCode" placeholder="Código TARDOC" className="input md:col-span-2" />}
            <button className="btn md:col-span-6">Añadir</button>
          </form>
          <form action={language} className="card flex flex-wrap items-end gap-2" data-testid="language-form">
            <input type="hidden" name="id" value={id} />
            <label className="text-sm">Idioma de la factura impresa
              <select name="language" className="input" defaultValue={inv.language ?? ""}>
                <option value="">{INVOICE_LANGUAGE_LABEL[invoiceLanguage(inv.clinic.canton)]} (el del cantón)</option>
                {INVOICE_LANGUAGES.map((l) => <option key={l} value={l}>{INVOICE_LANGUAGE_LABEL[l]}</option>)}
              </select>
            </label>
            <button className="btn">Guardar idioma</button>
            <p className="w-full text-xs text-stone-500">La factura y la parte de pago (QR) se imprimen en este idioma. Útil en cantones bilingües o para quien hable otra lengua.</p>
          </form>
          <form action={issue}><input type="hidden" name="id" value={id} /><button className="btn w-full py-3 text-base">{inv.billingType === "TARDOC" ? "Emitir y preparar envío a la caja" : "Emitir factura"}</button></form>
        </div>
      )}

      {edit && inv.status === "ISSUED" && (
        <div className="no-print grid gap-4 md:grid-cols-2">
          <form action={pay} className="card space-y-2">
            <h2 className="h2">Registrar cobro</h2>
            <input type="hidden" name="id" value={id} />
            <select name="method" className="input">
              {Object.entries(METHOD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <input name="amount" defaultValue={(due / 100).toFixed(2)} className="input" required />
            <button className="btn w-full">Cobrado</button>
          </form>
          {inv.payments.length === 0 && inv.creditNotes.length === 0 && (
            <form action={cancel} className="card space-y-2">
              <h2 className="h2">Anular factura</h2>
              <input type="hidden" name="id" value={id} />
              <input name="reason" placeholder="Motivo" className="input" required />
              <button className="btn-danger w-full">Anular</button>
              <p className="text-xs text-stone-500">La factura no se borra: queda anulada con su número. Si ya se ha cobrado algo, se corrige con un abono (lo hace dirección).</p>
            </form>
          )}
        </div>
      )}

      {creditable && (
        <form action={credit} className="no-print card space-y-3" data-testid="credit-form">
          <h2 className="h2">Hacer un abono</h2>
          <p className="text-xs text-stone-500">Una factura emitida no se cambia: lo que haya que corregir (un tratamiento que no se hizo, un precio equivocado, una devolución) se abona con un documento propio que hace referencia a esta factura.</p>
          <input type="hidden" name="id" value={id} />
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="all" /> Abonar toda la factura (lo que quede sin abonar)</label>
          <table className="table">
            <thead><tr><th>Concepto</th><th>Facturado</th><th>Ya abonado</th><th>Abonar ahora</th></tr></thead>
            <tbody>
              {inv.lines.map((l) => {
                const left = Math.round(Number(l.quantity) * 100 - l.creditedQuantity * 100) / 100;
                return (
                  <tr key={l.id}>
                    <td>{l.description}</td><td>{l.quantity.toString()}</td><td>{l.creditedQuantity || "—"}</td>
                    <td>{left > 0 ? (<><input type="hidden" name="lineId" value={l.id} /><input name={`q_${l.id}`} className="input w-24" inputMode="decimal" placeholder="0" aria-label={`Cantidad a abonar de ${l.description}`} /> <span className="text-xs text-stone-500">máx. {left}</span></>) : <span className="text-xs text-stone-500">abonada</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <input name="reason" placeholder="Motivo del abono (no se imprime)" className="input" maxLength={500} required />
          <label className="block text-sm">Si ya se había cobrado y hay que devolver dinero, ¿cómo se devuelve?
            <select name="refundMethod" className="input" defaultValue="">
              <option value="">(no hay que devolver nada)</option>
              {Object.entries(METHOD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <ConfirmSubmit className="btn-danger w-full" label="Emitir abono" question="¿Seguro? El abono no se puede deshacer." />
        </form>
      )}
    </div>
  );
}

function Row({ k, v, bold }: { k: string; v: string; bold?: boolean }) {
  return <div className={`flex justify-between ${bold ? "font-semibold" : ""}`}><span>{k}</span><span>{v}</span></div>;
}
