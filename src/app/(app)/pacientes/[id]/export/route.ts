import { NextResponse } from "next/server";
import { requireCtx } from "@/lib/session";
import { exportPatientData } from "@/lib/services/patients";

// Exportación completa de los datos de un paciente (derecho de acceso, nLPD).
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { ctx } = await requireCtx("clinical.view");
  const { id } = await params;
  const data = await exportPatientData(ctx, id);
  return new NextResponse(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="paciente-${id}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
