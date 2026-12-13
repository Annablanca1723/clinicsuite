import { EDITION_INFO } from "@/lib/edition";
import { pageFault } from "@/lib/blocks";
import Link from "next/link";
import type { BillingType } from "@prisma/client";
import { requireCtx } from "@/lib/session";
import { createInvoice, dailyCash, listInvoices } from "@/modules/billing";
import { listPatients } from "@/modules/patients";
import { can } from "@/lib/rbac";
import { runOnce, str } from "@/lib/actions";
import { chf } from "@/lib/money";
import { fDate, METHOD_LABEL, STATUS_LABEL } from "@/lib/format";
import { Flash } from "@/components/flash";

async function create(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("billing.edit");
  await runOnce(form, ctx, "/caja", () => createInvoice(ctx, str(form, "patientId"), str(form, "billingType") as BillingType), (inv) => `/caja/${inv.id}`);
}

const FILTERS = [["", "Todas"], ["DRAFT", "Borradores"], ["ISSUED", "Pendientes de cobro"], ["PAID", "Pagadas"], ["CANCELLED", "Anuladas"]];

export default async function Caja({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("billing.view");
  await pageFault("caja");
  const sp = await searchParams;
  const [invoices, cash, patients] = await Promise.all([listInvoices(ctx, sp.estado || undefined), dailyCash(ctx, new Date()), listPatients(ctx)]);
  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <h1 className="h1">Caja y facturas</h1>
      <div className="grid gap-6 lg:grid-cols-3">
        <section className="card lg:col-span-2">
          <div className="mb-3 flex flex-wrap gap-2 text-sm">
            {FILTERS.map(([v, l]) => (
              <Link key={v} href={v ? `/caja?estado=${v}` : "/caja"} className={`rounded-full px-3 py-1 ${(sp.estado ?? "") === v ? "bg-brand-600 text-white" : "bg-stone-100"}`}>{l}</Link>
            ))}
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
                  <td>{STATUS_LABEL[i.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <div className="space-y-6">
          <section className="card">
            <h2 className="h2">Cierre de caja de hoy</h2>
            <div className="text-2xl font-semibold">{chf(cash.total)}</div>
            <ul className="mt-2 text-sm text-stone-600">
              {Object.entries(cash.byMethod).map(([m, v]) => <li key={m}>{METHOD_LABEL[m]}: {chf(v)}</li>)}
            </ul>
            <p className="mt-2 text-xs text-stone-500">El programa no cobra: registra cómo se cobró (terminal, TWINT, efectivo).</p>
          </section>
          {can(ctx, "billing.edit") && (
            <form action={create} className="card space-y-2">
              <h2 className="h2">Factura o venta suelta</h2>
              <select name="patientId" className="input" required>
                <option value="">{EDITION_INFO[ctx.edition].client}…</option>
                {patients.map((p) => <option key={p.id} value={p.id}>{p.lastName}, {p.firstName}</option>)}
              </select>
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
