import { EDITION_INFO } from "@/lib/edition";
import { pageFault } from "@/lib/blocks";
import Link from "next/link";
import type { BillingType } from "@prisma/client";
import { requireCtx } from "@/lib/session";
import { createInvoice, dailyCash, isOverdue, listInvoices } from "@/modules/billing";
import { PatientPicker } from "@/components/patient-picker";
import { can } from "@/lib/rbac";
import { runOnce, str } from "@/lib/actions";
import { chf } from "@/lib/money";
import { fDate, METHOD_LABEL, parseIsoDay, STATUS_LABEL } from "@/lib/format";
import { Flash } from "@/components/flash";

async function create(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  await runOnce(form, ctx, "/caja", () => createInvoice(ctx, str(form, "patientId"), str(form, "billingType") as BillingType), (inv) => `/caja/${inv.id}`);
}

const FILTERS = [["", "Todas"], ["DRAFT", "Borradores"], ["ISSUED", "Pendientes de cobro"], ["VENCIDAS", "Vencidas"], ["PAID", "Pagadas"], ["CREDITED", "Abonadas"], ["CANCELLED", "Anuladas"]];

export default async function Caja({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("billing.view");
  await pageFault("caja");
  const sp = await searchParams;
  const estado = sp.estado ?? "";
  const desde = parseIsoDay(sp.desde) ?? undefined;
  const hasta = parseIsoDay(sp.hasta) ?? undefined;
  const [list, cash] = await Promise.all([
    listInvoices(ctx, { status: estado, overdue: estado === "VENCIDAS", from: desde, to: hasta, after: sp.tras, before: sp.antes }),
    dailyCash(ctx, new Date()),
  ]);
  const { rows: invoices, total } = list;
  const href = (over: Record<string, string | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ estado: estado || undefined, desde, hasta, ...over })) if (v) q.set(k, v);
    const s = q.toString();
    return s ? `/caja?${s}` : "/caja";
  };
  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <h1 className="h1">Caja y facturas</h1>
      <div className="grid gap-6 lg:grid-cols-3">
        <section className="card lg:col-span-2">
          <div className="mb-3 flex flex-wrap gap-2 text-sm">
            {FILTERS.map(([v, l]) => (
              <Link key={v} href={href({ estado: v || undefined })} className={`rounded-full px-3 py-1 ${estado === v ? "bg-brand-600 text-white" : "bg-stone-100"}`}>{l}</Link>
            ))}
          </div>
          <form className="mb-3 flex flex-wrap items-end gap-2 text-sm">
            {estado && <input type="hidden" name="estado" value={estado} />}
            <div><label className="label">Desde</label><input type="date" name="desde" defaultValue={desde} className="input" /></div>
            <div><label className="label">Hasta</label><input type="date" name="hasta" defaultValue={hasta} className="input" /></div>
            <button className="btn-secondary">Filtrar</button>
            {(desde || hasta) && <Link className="text-brand-700 underline" href={href({ desde: undefined, hasta: undefined })}>Quitar fechas</Link>}
          </form>
          {/* Totales de TODAS las facturas del filtro, no solo de esta página (ronda de pruebas 110). */}
          <div className="mb-3 flex flex-wrap gap-4 text-sm" data-testid="invoice-totals">
            <span><strong>{total}</strong> facturas</span>
            <span>Facturado (sin anuladas ni borradores): <strong>{chf(list.billedRappen)}</strong></span>
            {list.openRappen > 0 && <span className="text-amber-800">Pendiente de cobro: <strong>{chf(list.openRappen)}</strong></span>}
          </div>
          <table className="table">
            <thead><tr><th>Nº</th><th>Fecha</th><th>{EDITION_INFO[ctx.edition].client}</th><th>Tipo</th><th>Total</th><th>Estado</th></tr></thead>
            <tbody>
              {invoices.map((i) => (
                <tr key={i.id}>
                  <td><Link className="text-brand-700 underline" href={`/caja/${i.id}`}>{i.number ?? "Borrador"}</Link></td>
                  <td>{fDate(i.issuedAt ?? i.createdAt)}</td>
                  <td>{i.patient.lastName}, {i.patient.firstName}</td>
                  <td>{i.billingType === "TARDOC" ? "TARDOC" : "Privada"}</td>
                  <td>{chf(i.totalRappen)}</td>
                  <td>{isOverdue(i) ? <span className="font-medium text-red-700">Vencida</span> : STATUS_LABEL[i.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {invoices.length === 0 && <p className="text-sm text-stone-500">No hay facturas con este filtro.</p>}
          {total > 0 && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm text-stone-600" data-testid="invoices-paging">
              <span>{invoices.length} de {total} en esta página</span>
              {/* Páginas por posición fija: cobrar mientras se recorre no hace saltar facturas (revisión fiscal M1). */}
              <span className="flex gap-2">
                {list.prevCursor && <Link className="btn-secondary" href={href({ antes: list.prevCursor })}>← Más recientes</Link>}
                {list.nextCursor && <Link className="btn-secondary" href={href({ tras: list.nextCursor })}>Más antiguas →</Link>}
              </span>
            </div>
          )}
        </section>
        <div className="space-y-6">
          <section className="card">
            <h2 className="h2">Cierre de caja de hoy</h2>
            <div className="text-2xl font-semibold">{chf(cash.total)}</div>
            <ul className="mt-2 text-sm text-stone-600">
              {Object.entries(cash.byMethod).map(([m, v]) => <li key={m}>{METHOD_LABEL[m]}: {chf(v)}</li>)}
              {cash.refundedRappen > 0 && <li data-testid="cash-refunds">Devuelto con abonos: − {chf(cash.refundedRappen)}</li>}
            </ul>
            <p className="mt-2 text-xs text-stone-500">El programa no cobra: registra cómo se cobró (terminal, TWINT, efectivo).</p>
          </section>
          {can(ctx, "billing.edit") && (
            <form action={create} className="card space-y-2">
              <h2 className="h2">Factura o venta suelta</h2>
              <PatientPicker label={EDITION_INFO[ctx.edition].client} />
              <select name="billingType" className="input">
                <option value="PRIVATE">Privada</option>
                {ctx.edition === "MEDICAL" && <option value="TARDOC">TARDOC (seguro básico)</option>}
              </select>
              <button className="btn w-full">Crear borrador</button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
