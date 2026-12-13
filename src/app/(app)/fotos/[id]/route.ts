import { NextResponse } from "next/server";
import { requireCtx } from "@/lib/session";
import { isStorageUnavailable } from "@/lib/storage";
import { readPhoto } from "@/modules/clinical";

// Sirve una foto clínica descifrada solo a personal clínico; nunca se guarda en caché.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { ctx } = await requireCtx("clinical.view");
  const { id } = await params;
  try {
    const { data, mime } = await readPhoto(ctx, id);
    return new NextResponse(new Uint8Array(data), {
      headers: {
        "Content-Type": mime,
        "Cache-Control": "private, no-store, max-age=0",
        "Content-Disposition": "inline",
      },
    });
  } catch (e) {
    // Almacén caído: 503 para que se vea que es temporal (y no «no existe»).
    if (isStorageUnavailable(e)) {
      return new NextResponse("El almacén de fotos no responde. Inténtalo en unos minutos.", { status: 503, headers: { "Retry-After": "30", "Cache-Control": "no-store" } });
    }
    return new NextResponse("No encontrada", { status: 404 });
  }
}
