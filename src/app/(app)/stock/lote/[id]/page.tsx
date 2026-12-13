import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { orNotFound } from "@/lib/pages";
import { lotRecall } from "@/modules/inventory";
import { fDate, fDateTime, UNIT_LABEL } from "@/lib/format";
import { INJECTION_FIX_LABEL, type CorrectionReason, type VoidReason } from "@/modules/clinical";

const MOVE_LABEL: Record<string, string> = { RECEIPT: "Entrada", INJECTION: "Inyección", SALE: "Venta", ADJUSTMENT: "Ajuste", INJECTION_REVERSAL: "Inyección anulada (devuelto)" };

/** Estado de cada inyección en la retirada (F14, C5): las anuladas siguen apareciendo, marcadas. */
function status(v: { reasons: string[]; replacement: { lot: { lotNumber: string } } | null } | null) {
  if (!v) return "Válida";
  const why = v.reasons.map((r) => INJECTION_FIX_LABEL[r as CorrectionReason | VoidReason] ?? r).join(", ");
  return v.replacement ? `Anulada: corregida (${why}) · lote bueno ${v.replacement.lot.lotNumber}` : `Anulada: ${why}`;
}

export default async function LotPage({ params }: { params: Promise<{ id: string }> }) {
  const { ctx } = await requireCtx("clinical.view");
  const { id } = await params;
  const lot = await orNotFound(lotRecall(ctx, id));
  const u = UNIT_LABEL[lot.product.unit];
  const patients = new Map(lot.injections.filter((i) => !i.void).map((i) => [i.patient.id, i.patient]));
  return (
    <div className="space-y-6">
      <div>
        <h1 className="h1">Lote {lot.lotNumber}</h1>
        <p className="text-sm text-stone-500">{lot.product.name} · caduca {fDate(lot.expiresAt)} · quedan {lot.quantity.toString()} {u}{lot.supplier ? ` · ${lot.supplier}` : ""}</p>
      </div>
      <section className="card">
        <h2 className="h2">Pacientes tratados con este lote ({patients.size})</h2>
        <p className="mb-3 text-sm text-stone-500">Lista para una retirada o alerta de Swissmedic o del fabricante. Las inyecciones anuladas siguen en la lista, marcadas, para poder comprobarlas.</p>
        <table className="table">
          <thead><tr><th>Fecha de la inyección</th><th>Estado</th><th>Paciente</th><th>Contacto</th><th>Zona</th><th>Dosis</th><th>Profesional</th></tr></thead>
          <tbody>
            {lot.injections.map((i) => (
              <tr key={i.id} data-testid="recall-row" className={i.void ? "text-stone-400" : undefined}>
                <td>{fDateTime(i.administeredAt)}</td>
                <td data-testid="recall-status">{status(i.void)}{i.expiredAtAdministration ? " · caducado en la administración" : ""}</td>
                <td><Link className="text-brand-700 underline" href={`/pacientes/${i.patient.id}`}>{i.patient.lastName}, {i.patient.firstName}</Link></td>
                <td className="text-stone-600">{i.patient.phone}<div>{i.patient.email}</div></td>
                <td>{i.zone}</td><td>{i.quantity.toString()} {u}</td><td>{i.practitioner.name}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="card">
        <h2 className="h2">Movimientos</h2>
        <table className="table">
          <tbody>
            {lot.movements.map((m) => (
              <tr key={m.id}><td>{fDateTime(m.createdAt)}</td><td>{MOVE_LABEL[m.type]}</td><td>{m.quantity.toString()} {u}</td><td className="text-stone-500">{m.reason}</td></tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
