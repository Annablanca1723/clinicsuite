import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { EDITION_INFO } from "@/lib/edition";
import { listAppointments } from "@/modules/scheduling";
import { listStock } from "@/modules/inventory";
import { listInvoices, dailyCash } from "@/modules/billing";
import { can } from "@/lib/rbac";
import { chf } from "@/lib/money";
import { fDate, fTime, STATUS_LABEL, UNIT_LABEL } from "@/lib/format";
import { Flash } from "@/components/flash";

export default async function Today({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx, user } = await requireCtx("agenda.view");
  const sp = await searchParams;
  const from = new Date(); from.setHours(0, 0, 0, 0);
  const to = new Date(from); to.setDate(to.getDate() + 1);
  const appts = await listAppointments(ctx, from, to);
  const mine = user.role === "DOCTOR" || user.role === "NURSE" || user.role === "THERAPIST";
  const shown = mine ? appts.filter((a) => a.practitionerId === user.id) : appts;

  const stock = can(ctx, "stock.view") ? await listStock(ctx) : [];
  const low = stock.filter((p) => p.low);
  const expiring = stock.flatMap((p) => p.lots.filter((l) => l.expiringSoon).map((l) => ({ p, l })));
  const billing = can(ctx, "billing.view");
  const pending = billing ? (await listInvoices(ctx)).filter((i) => i.status === "DRAFT" || i.status === "ISSUED") : [];
  const cash = billing ? await dailyCash(ctx, new Date()) : null;

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div>
        <h1 className="h1">Hoy, {fDate(new Date())}</h1>
        <p className="text-sm text-stone-500">{mine ? "Tus citas" : `Todas las citas de ${EDITION_INFO[ctx.edition].business}`}</p>
      </div>
      <div className="grid gap-6 lg:grid-cols-3">
        <section className="card lg:col-span-2">
          <h2 className="h2">Citas ({shown.length})</h2>
          {shown.length === 0 && <p className="text-sm text-stone-500">No hay citas hoy.</p>}
          <table className="table">
            <tbody>
              {shown.map((a) => (
                <tr key={a.id}>
                  <td className="w-16 font-medium">{fTime(a.startsAt)}</td>
                  <td>
                    <Link className="text-brand-700 hover:underline" href={`/pacientes/${a.patient.id}`}>
                      {a.patient.firstName} {a.patient.lastName}
                    </Link>
                    <div className="text-xs text-stone-500">{a.service.name}</div>
                  </td>
                  <td className="text-stone-600">{a.practitioner.name}</td>
                  <td className="text-stone-600">{a.room?.name}</td>
                  <td><span className="badge bg-stone-100 text-stone-700">{STATUS_LABEL[a.status]}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <div className="space-y-6">
          {cash && (
            <section className="card">
              <h2 className="h2">Caja de hoy</h2>
              <div className="text-2xl font-semibold">{chf(cash.total)}</div>
              <p className="text-sm text-stone-500">{cash.count} cobros · {pending.length} facturas por cerrar</p>
            </section>
          )}
          {can(ctx, "stock.view") && (
            <section className="card">
              <h2 className="h2">Avisos de stock</h2>
              {low.length === 0 && expiring.length === 0 && <p className="text-sm text-stone-500">Todo en orden.</p>}
              <ul className="space-y-1 text-sm">
                {low.map((p) => (
                  <li key={p.id} className="text-amber-800">Bajo mínimo: {p.name} ({p.total.toString()} {UNIT_LABEL[p.unit]})</li>
                ))}
                {expiring.map(({ p, l }) => (
                  <li key={l.id} className="text-amber-800">Caduca {fDate(l.expiresAt)}: {p.name}, lote {l.lotNumber}</li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
