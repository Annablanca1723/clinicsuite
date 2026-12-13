import { NextResponse } from "next/server";
import { requireCtx } from "@/lib/session";
import { exportPatientData } from "@/modules/privacy";
import { NotFoundError } from "@/lib/errors";

// Exportación completa de los datos de un paciente (derecho de acceso, nLPD).
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { ctx } = await requireCtx("privacy.export");
  const { id } = await params;
  let data;
  try {
    data = await exportPatientData(ctx, id);
  } catch (e) {
    if (e instanceof NotFoundError) return new NextResponse("No encontrado", { status: 404 });
    throw e;
  }
  return new NextResponse(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="paciente-${id}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
