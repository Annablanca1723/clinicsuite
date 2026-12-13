import { NextResponse } from "next/server";
import { requireCtx } from "@/lib/session";
import { searchPatients } from "@/modules/patients";

// Buscador de fichas para los formularios (Nueva cita, Factura): con miles de fichas no sirve un desplegable.
// POST y no GET: el texto buscado (un nombre) no debe quedar en los registros del proxy ni del navegador.
const PICKER_SIZE = 20;

export async function POST(req: Request) {
  const { ctx } = await requireCtx("patient.view");
  let q = "";
  try {
    const body = (await req.json()) as { q?: unknown };
    q = typeof body.q === "string" ? body.q.slice(0, 100) : "";
  } catch { /* cuerpo vacío o roto: búsqueda vacía */ }
  if (q.trim().length < 2) return NextResponse.json({ rows: [], total: 0 }, { headers: { "Cache-Control": "no-store" } });
  const r = await searchPatients(ctx, q, { pageSize: PICKER_SIZE });
  return NextResponse.json(
    {
      rows: r.rows.map((p) => ({ id: p.id, name: `${p.lastName}, ${p.firstName}`, birth: p.birthDate ? new Date(p.birthDate).toLocaleDateString("de-CH", { timeZone: "Europe/Zurich" }) : null })),
      total: r.total,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
