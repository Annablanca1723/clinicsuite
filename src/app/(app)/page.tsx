import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { EDITION_INFO } from "@/lib/edition";
import { listAppointments } from "@/modules/scheduling";
import { listStock } from "@/modules/inventory";
import { dailyCash, openInvoiceCount } from "@/modules/billing";
import { can } from "@/lib/rbac";
import { chf } from "@/lib/money";
import { fDate, fTime, nextIsoDay, STATUS_LABEL, swissToday, UNIT_LABEL, zurichDayStart } from "@/lib/format";
import { Flash } from "@/components/flash";
import { BlockError } from "@/components/block-error";
import { failed, load } from "@/lib/blocks";
import { recentPhysicianGrants } from "@/lib/users";
import { INJECTION_FIX_LABEL, recentInjectionVoids } from "@/modules/clinical";

export default async function Today({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx, user } = await requireCtx("agenda.view");
  const sp = await searchParams;
  // Hoy en hora de Zúrich, sin depender de la TZ del proceso (revisión PR 37, C2).
  const today = swissToday();
  const from = zurichDayStart(today);
  const to = zurichDayStart(nextIsoDay(today));
  const billing = can(ctx, "billing.view");
  // Agenda, stock y caja se cargan por separado: si una falla, las otras se ven igual.
  const [apptsR, stockR, cashR, grantsR, voidsR] = await Promise.all([
    load("citas", () => listAppointments(ctx, from, to)),
    load("stock", async () => (can(ctx, "stock.view") ? listStock(ctx) : [])),
    load("caja", async () => (billing
      ? { cash: await dailyCash(ctx, new Date()), pending: await openInvoiceCount(ctx) }
      : null)),
    load("accesos de médico", () => recentPhysicianGrants(ctx)),
    // Inyecciones anuladas sin registro bueno (F14): dirección y médicos las ven 30 días.
    load("inyecciones anuladas", async () => (ctx.edition === "MEDICAL" ? recentInjectionVoids(ctx) : [])),
  ]);
  const grants = grantsR.ok ? grantsR.value : [];
  const voids = voidsR.ok ? voidsR.value : [];
  const appts = apptsR.ok ? apptsR.value : [];
  const mine = user.role === "DOCTOR" || user.role === "NURSE" || user.role === "THERAPIST";
  const shown = mine ? appts.filter((a) => a.practitionerId === user.id) : appts;
  const stock = stockR.ok ? stockR.value : [];
  const low = stock.filter((p) => p.low);
  const expiring = stock.flatMap((p) => p.lots.filter((l) => l.expiringSoon).map((l) => ({ p, l })));
  const cash = cashR.ok ? cashR.value?.cash ?? null : null;
  const pending = cashR.ok ? cashR.value?.pending ?? 0 : 0;

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      {grants.length > 0 && (
        <div className="card border-amber-300 bg-amber-50 text-sm" data-testid="physician-grants">
          <strong>Cambios en el acceso de médico</strong> (quién ve historias clínicas) en los últimos 30 días:{" "}
          {grants.map((g) => `${g.name}: ${g.kind === "granted" ? "acceso concedido" : "credenciales restablecidas, acceso suspendido hasta que soporte lo confirme con la persona"} (${fDate(g.at)})`).join("; ")}.
          {" "}Si no lo esperabas, avisa a soporte y revisa Ajustes › Usuarios.
        </div>
      )}
      {voids.length > 0 && (
        <div className="card border-amber-300 bg-amber-50 text-sm" data-testid="injection-voids">
          <strong>Inyecciones anuladas sin registro bueno</strong> en los últimos 30 días:{" "}
          {voids.map((v) => `${fDate(v.at)}, ${v.by}: ${INJECTION_FIX_LABEL[v.reason]}`).join("; ")}.
          {" "}Si alguna se puso de verdad, una retirada del lote no encontraría a la paciente: revísalo.
        </div>
      )}
      <div>
        <h1 className="h1">Hoy, {fDate(new Date())}</h1>
        <p className="text-sm text-stone-500">{mine ? "Tus citas" : `Todas las citas de ${EDITION_INFO[ctx.edition].business}`}</p>
      </div>
      <div className="grid gap-6 lg:grid-cols-3">
        <section className="card lg:col-span-2">
          <h2 className="h2">Citas {apptsR.ok && `(${shown.length})`}</h2>
          {!apptsR.ok && <BlockError what="La agenda de hoy" failures={failed(apptsR)} />}
          {apptsR.ok && shown.length === 0 && <p className="text-sm text-stone-500">No hay citas hoy.</p>}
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
          {billing && !cashR.ok && (
            <section className="card">
              <h2 className="h2">Caja de hoy</h2>
              <BlockError what="La caja de hoy" failures={failed(cashR)} />
            </section>
          )}
          {cash && (
            <section className="card">
              <h2 className="h2">Caja de hoy</h2>
              <div className="text-2xl font-semibold">{chf(cash.total)}</div>
              <p className="text-sm text-stone-500">{cash.count} cobros · {pending} facturas por cerrar</p>
            </section>
          )}
          {can(ctx, "stock.view") && (
            <section className="card">
              <h2 className="h2">Avisos de stock</h2>
              {!stockR.ok && <BlockError what="Los avisos de stock" failures={failed(stockR)} />}
              {stockR.ok && low.length === 0 && expiring.length === 0 && <p className="text-sm text-stone-500">Todo en orden.</p>}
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
