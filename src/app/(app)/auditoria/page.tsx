import { db } from "@/lib/db";
import { requireCtx } from "@/lib/session";
import { fDateTime } from "@/lib/format";

export default async function Audit({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("audit.view");
  const sp = await searchParams;
  const logs = await db.auditLog.findMany({
    where: { clinicId: ctx.clinicId, ...(sp.accion && { action: { startsWith: sp.accion } }) },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  const users = new Map((await db.user.findMany({ where: { clinicId: ctx.clinicId } })).map((u) => [u.id, u.name]));
  return (
    <div className="space-y-6">
      <h1 className="h1">Registro de accesos</h1>
      <p className="text-sm text-stone-500">Quién vio o cambió qué y cuándo. Este registro no se puede modificar ni borrar.</p>
      <form className="flex max-w-md gap-2">
        <input name="accion" defaultValue={sp.accion} placeholder="Filtrar: patient, clinical, invoice, auth…" className="input" />
        <button className="btn-secondary">Filtrar</button>
      </form>
      <section className="card">
        <table className="table">
          <thead><tr><th>Fecha</th><th>Usuario</th><th>Acción</th><th>Objeto</th><th>IP</th></tr></thead>
          <tbody>
            {logs.map((l) => (
              <tr key={l.id.toString()}>
                <td className="whitespace-nowrap">{fDateTime(l.createdAt)}</td>
                <td>{l.userId ? users.get(l.userId) : "—"}</td>
                <td className="font-mono text-xs">{l.action}</td>
                <td className="font-mono text-xs text-stone-500">{l.entity} {l.entityId?.slice(-8)}</td>
                <td className="text-xs text-stone-500">{l.ip}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
