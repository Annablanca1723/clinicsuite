import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { orNotFound } from "@/lib/pages";
import { runOnce, str } from "@/lib/actions";
import { fDateTime } from "@/lib/format";
import { Flash } from "@/components/flash";
import { getPatient } from "@/modules/patients";
import { EXPORT_TTL_DAYS, listExports, requestExport } from "@/modules/privacy";

// Derecho de acceso (nLPD art. 25): la exportación se prepara en segundo plano (worker) y se descarga
// aquí cuando está lista. Así una paciente con muchas fotos no bloquea el programa a nadie.
async function prepare(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("privacy.export");
  const id = str(form, "id");
  await runOnce(form, ctx, `/pacientes/${id}/exportaciones`, () => requestExport(ctx, id),
    `/pacientes/${id}/exportaciones?ok=1`);
}

const STATUS: Record<string, string> = {
  PENDING: "En cola",
  RUNNING: "Preparándose…",
  READY: "Lista",
  FAILED: "No se pudo preparar",
  EXPIRED: "Caducada (borrada)",
};

const size = (b: number | null) => (b === null ? "" : b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);

export default async function Exports({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("privacy.export");
  const { id } = await params;
  const sp = await searchParams;
  const patient = await orNotFound(getPatient(ctx, id));
  const rows = await listExports(ctx, id);
  const busy = rows.some((r) => r.status === "PENDING" || r.status === "RUNNING");
  return (
    <div className="space-y-4">
      {busy && <meta httpEquiv="refresh" content="5" />}
      <Flash sp={sp} />
      <Link href={`/pacientes/${id}`} className="text-sm underline">← Volver a la ficha</Link>
      <h1 className="h1">Exportar datos de {patient.firstName} {patient.lastName}</h1>
      <p className="max-w-2xl text-sm text-stone-600">
        Un fichero ZIP con todos sus datos: <b>LEEME-datos.html</b> (se abre con doble clic, para leerlo o imprimirlo),
        <code>datos.json</code> (lo mismo, para llevarlo a otro programa) y sus fotos. Se prepara en segundo plano: puedes seguir
        trabajando y volver luego. El fichero se borra a los {EXPORT_TTL_DAYS} días. Cada descarga queda registrada.
      </p>
      <form action={prepare}>
        <input type="hidden" name="id" value={id} />
        <button className="btn" disabled={busy} data-testid="export-prepare">Preparar exportación</button>
      </form>
      <table className="w-full max-w-3xl text-sm" data-testid="export-list">
        <thead><tr className="text-left text-stone-500"><th>Pedida</th><th>Estado</th><th>Tamaño</th><th>Fotos</th><th /></tr></thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={5} className="py-2 text-stone-500">Todavía no se ha pedido ninguna.</td></tr>}
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-stone-200">
              <td className="py-2">{fDateTime(r.createdAt)}</td>
              <td data-testid="export-status">{STATUS[r.status]}{r.error && <span className="block text-xs text-red-700">{r.error}</span>}</td>
              <td>{size(r.bytes)}</td>
              <td>{r.photoCount ?? ""}</td>
              <td>
                {r.status === "READY" && (
                  <a className="underline" href={`/pacientes/${id}/exportaciones/${r.id}`} data-testid="export-download">
                    Descargar{r.expiresAt && ` (hasta ${fDateTime(r.expiresAt)})`}
                  </a>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.some((r) => r.status === "READY") && (
        <p className="max-w-2xl text-xs text-stone-500">Huella SHA-256 del ZIP (para comprobar que llega íntegro): {rows.find((r) => r.status === "READY")?.sha256}</p>
      )}
    </div>
  );
}
