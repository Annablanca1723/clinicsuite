import Link from "next/link";
import { listAudit } from "@/lib/audit";
import { AUDIT_GROUPS, auditLabel } from "@/lib/audit-labels";
import { requireCtx } from "@/lib/session";
import { fDateTime, parseIsoDay, zurichDayStart } from "@/lib/format";
import { can } from "@/lib/rbac";
import { patientNames } from "@/modules/patients";

const nextDay = (day: string) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** Paciente a la que se refiere la fila: la ficha misma o la que figura en el detalle (solo identificadores). */
function patientOf(l: { entity: string; entityId: string | null; detail: unknown }): string | null {
  if (l.entity === "Patient" && l.entityId) return l.entityId;
  const d = l.detail as { patientId?: unknown } | null;
  return d && typeof d.patientId === "string" ? d.patientId : null;
}

export default async function Audit({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("audit.view");
  const sp = await searchParams;
  const from = parseIsoDay(sp.desde);
  const to = parseIsoDay(sp.hasta);
  const before = /^\d{1,19}$/.test(sp.antes ?? "") ? BigInt(sp.antes) : null;
  const { logs, next, users } = await listAudit(ctx, {
    action: sp.accion || null, userId: sp.usuario || null, before,
    from: from ? zurichDayStart(from) : null, to: to ? zurichDayStart(nextDay(to)) : null,
  });
  const names = can(ctx, "patient.view") ? await patientNames(ctx, logs.map(patientOf).filter((x): x is string => !!x)) : new Map<string, string>();
  const qs = (extra: Record<string, string>) =>
    "?" + new URLSearchParams(Object.entries({ accion: sp.accion ?? "", usuario: sp.usuario ?? "", desde: sp.desde ?? "", hasta: sp.hasta ?? "", ...extra }).filter(([, v]) => v)).toString();
  return (
    <div className="space-y-6">
      <h1 className="h1">Registro de accesos</h1>
      <p className="text-sm text-stone-500">Quién vio o cambió qué y cuándo. Este registro no se puede modificar ni borrar.</p>
      <form className="grid max-w-4xl gap-2 md:grid-cols-5" data-testid="audit-filters">
        <label className="text-xs text-stone-500">Desde<input type="date" name="desde" defaultValue={from ?? ""} className="input" /></label>
        <label className="text-xs text-stone-500">Hasta<input type="date" name="hasta" defaultValue={to ?? ""} className="input" /></label>
        <label className="text-xs text-stone-500">Persona
          <select name="usuario" defaultValue={sp.usuario ?? ""} className="input">
            <option value="">Todas</option>
            {[...users].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label className="text-xs text-stone-500">Qué
          <select name="accion" defaultValue={sp.accion ?? ""} className="input">
            <option value="">Todo</option>
            {Object.entries(AUDIT_GROUPS).map(([k, label]) => <option key={k} value={`${k}.`}>{label}</option>)}
          </select>
        </label>
        <button className="btn-secondary self-end">Filtrar</button>
      </form>
      <section className="card">
        <table className="table">
          <thead><tr><th>Fecha</th><th>Persona</th><th>Qué hizo</th><th>Sobre</th><th>IP</th></tr></thead>
          <tbody>
            {logs.map((l) => {
              const pid = patientOf(l);
              return (
                <tr key={l.id.toString()} data-testid="audit-row">
                  <td className="whitespace-nowrap">{fDateTime(l.createdAt)}</td>
                  <td>{l.userId ? users.get(l.userId) ?? "cuenta de otra clínica" : "el sistema"}</td>
                  <td title={l.action}>{auditLabel(l.action)}</td>
                  <td className="text-stone-600">
                    {pid && names.get(pid) ? <Link className="underline" href={`/pacientes/${pid}`}>{names.get(pid)}</Link> : <span className="font-mono text-xs text-stone-400">{l.entity} {l.entityId?.slice(-8)}</span>}
                  </td>
                  <td className="text-xs text-stone-500">{l.ip}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {logs.length === 0 && <p className="text-sm text-stone-500">Nada con esos filtros.</p>}
        <div className="mt-3 flex gap-3 text-sm">
          {before != null && <Link className="underline" href={`/auditoria${qs({})}`}>Lo más reciente</Link>}
          {next != null && <Link className="underline" data-testid="audit-older" href={`/auditoria${qs({ antes: next.toString() })}`}>Más antiguos</Link>}
        </div>
      </section>
    </div>
  );
}
