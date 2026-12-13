import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { requireCtx } from "@/lib/session";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { isStorageUnavailable } from "@/lib/storage";
import { openExport } from "@/modules/privacy";

// Descarga de una exportación lista: se descifra en flujo, sin cargarla en memoria.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; exportId: string }> }) {
  const { ctx } = await requireCtx("privacy.export");
  const { id, exportId } = await params;
  try {
    const { stream, fileName, bytes } = await openExport(ctx, exportId);
    return new NextResponse(Readable.toWeb(stream) as ReadableStream, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Length": String(bytes),
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "private, no-store, max-age=0",
      },
    });
  } catch (e) {
    if (isStorageUnavailable(e)) return new NextResponse("El almacén no responde. Inténtalo en unos minutos.", { status: 503, headers: { "Retry-After": "30" } });
    if (e instanceof NotFoundError) return new NextResponse("No encontrado", { status: 404 });
    // Location relativa: detrás del balanceador, _req.url lleva el host interno (revisión PR 20, M5).
    if (e instanceof BusinessError)
      return new NextResponse(null, { status: 303, headers: { Location: `/pacientes/${encodeURIComponent(id)}/exportaciones?error=${encodeURIComponent(e.message)}` } });
    throw e;
  }
}
