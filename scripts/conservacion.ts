// Fin del plazo de conservación de las fotos clínicas (ejecutar en el servidor, p. ej. una vez al mes).
//   npm run conservacion -- --operador "Nombre"              → simula en todas las clínicas: cuántas fotos se destruirían
//   npm run conservacion -- --operador "Nombre" --ejecutar   → destruye los ficheros y deja el rastro en el registro
// El plazo de cada clínica es Clinic.retentionYears (por defecto 20 años desde la última anotación clínica).
import { parseArgs } from "node:util";
import { db } from "../src/lib/db";
import { destroyExpiredPhotos } from "../src/modules/clinical";

async function main() {
  const { values: v } = parseArgs({ options: { operador: { type: "string" }, ejecutar: { type: "boolean", default: false } } });
  for (const c of await db.clinic.findMany({ select: { id: true, name: true, retentionYears: true } })) {
    const r = await destroyExpiredPhotos(c.id, { retentionYears: c.retentionYears, operator: v.operador ?? "", execute: !!v.ejecutar });
    console.log(`${c.name}: ${v.ejecutar ? `${r.destroyed} fotos destruidas` : `${r.wouldDestroy} fotos se destruirían (simulación)`} · plazo ${c.retentionYears} años`);
  }
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
