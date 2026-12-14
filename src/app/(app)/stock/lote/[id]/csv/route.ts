import { NextResponse } from "next/server";
import { requireCtx } from "@/lib/session";
import { toCsv } from "@/lib/csv";
import { fDateTime } from "@/lib/format";
import { lotRecall } from "@/modules/inventory";
import { injectionStatusLabel } from "@/modules/clinical";
import { RECALL_CSV_HEADER } from "@/lib/csv";

// Retirada de lote en CSV (ronda de 117 pruebas, 87): para avisar a las pacientes ante una alerta de Swissmedic
// o del fabricante. Solo lo necesario para avisar (minimización, art. 6 nLPD): sin zona ni dosis. Datos de salud: solo personal clínico, queda en el registro (lot.recall_export) y no se guarda en caché.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { ctx } = await requireCtx("clinical.view");
  const { id } = await params;
  const lot = await lotRecall(ctx, id, { export: true }).catch(() => null);
  if (!lot) return new NextResponse("No encontrado", { status: 404 });
  const csv = toCsv(
    RECALL_CSV_HEADER,
    lot.injections.map((i) => [
      fDateTime(i.administeredAt), injectionStatusLabel(i.void, i.expiredAtAdministration), i.patient.lastName, i.patient.firstName,
      i.patient.phone, i.patient.email, i.practitioner.name,
    ]),
  );
  const file = `retirada-lote-${lot.lotNumber.replace(/[^A-Za-z0-9_-]/g, "_")}.csv`;
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${file}"`,
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}
