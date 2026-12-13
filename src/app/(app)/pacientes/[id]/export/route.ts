import { NextResponse } from "next/server";
import { requireCtx } from "@/lib/session";

// Antes la exportación se generaba aquí, en la memoria del servidor web (4 a la vez = 7 GB, pruebas de
// volumen). Ahora la prepara el worker: este enlace antiguo lleva a la pantalla nueva.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireCtx("privacy.export");
  const { id } = await params;
  return NextResponse.redirect(new URL(`/pacientes/${encodeURIComponent(id)}/exportaciones`, req.url), 308);
}
