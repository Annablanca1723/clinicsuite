import { NextResponse, type NextRequest } from "next/server";
import { checkDatabase, isDraining } from "@/lib/health";

// Comprobación de salud (ruta pública, sin datos):
// - /api/health            «listo»: lo usan el balanceador y la monitorización externa. 503 si la base no
//                          responde o si el servidor se está retirando para un despliegue.
// - /api/health?check=live «vivo»: no mira la base. Lo usa el HEALTHCHECK de Docker; si falla, el vigilante
//                          de cada servidor (reiniciar-colgados.timer) reinicia el contenedor (Docker solo no lo
//                          hace). No se usa en el balanceador, para no retirar servidores sanos si falla la base.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get("check") === "live") return NextResponse.json({ status: "alive" }, { headers: NO_STORE });
  const status = isDraining() ? "draining" : (await checkDatabase()) ? "ok" : "db_unavailable";
  return NextResponse.json({ status }, { status: status === "ok" ? 200 : 503, headers: NO_STORE });
}
