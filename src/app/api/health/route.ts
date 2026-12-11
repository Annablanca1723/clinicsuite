import { NextResponse } from "next/server";
import { checkDatabase } from "@/lib/health";

// Comprobación de salud para el balanceador y la monitorización externa.
export const dynamic = "force-dynamic";

export async function GET() {
  const ok = await checkDatabase();
  return NextResponse.json(
    { status: ok ? "ok" : "db_unavailable" },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
