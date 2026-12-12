// Fin del plazo de conservación de las fotos clínicas (ejecutar en el servidor, p. ej. una vez al mes).
//   npm run conservacion -- --operador "Nombre"
//       → revisión: lista por clínica las pacientes y fotos que se destruirían, y una huella.
//   npm run conservacion -- --operador "Nombre" --clinica <id> --confirmar <huella>
//       → destruye EXACTAMENTE esa lista (si ha cambiado algo, la huella no coincide y no hace nada).
// Plazo: Clinic.retentionYears (mínimo 20 años, art. 128a CO) desde la ÚLTIMA actividad de la paciente
// (anamnesis, citas, facturas, notas, inyecciones, fotos, consentimientos). Un bloqueo legal lo impide.
import { parseArgs } from "node:util";
import { db } from "../src/lib/db";
import { executePhotoDestruction, planPhotoDestruction } from "../src/modules/privacy";
import { retryBlobRemoval } from "../src/modules/clinical";

async function main() {
  const { values: v } = parseArgs({
    options: { operador: { type: "string" }, clinica: { type: "string" }, confirmar: { type: "string" } },
  });
  const operator = v.operador?.trim();
  if (!operator) throw new Error("Falta --operador \"Nombre\"");
  if (v.confirmar && !v.clinica) throw new Error("Con --confirmar hay que indicar --clinica <id>");

  const clinics = await db.clinic.findMany({
    where: v.clinica ? { id: v.clinica } : {},
    select: { id: true, name: true, retentionYears: true },
  });
  if (v.clinica && clinics.length === 0) throw new Error("No existe esa clínica");

  for (const c of clinics) {
    // Un fallo en una clínica no detiene las demás.
    try {
      if (v.confirmar) {
        const r = await executePhotoDestruction(c.id, c.retentionYears, operator, v.confirmar);
        console.log(`${c.name}: ${r.destroyed} fotos destruidas · ficheros borrados ${r.removed}, pendientes ${r.pending}`);
        continue;
      }
      const blobs = await retryBlobRemoval(c.id); // reintenta ficheros que quedaron sin borrar
      const plan = await planPhotoDestruction(c.id, c.retentionYears);
      console.log(`\n${c.name} (${c.id}) · plazo ${c.retentionYears} años · sin actividad desde ${plan.cutoff.toISOString().slice(0, 10)}`);
      if (blobs.removed || blobs.pending) console.log(`  Ficheros pendientes de borrar: ${blobs.removed} borrados ahora, ${blobs.pending} siguen pendientes`);
      if (plan.photoIds.length === 0) { console.log("  Nada que destruir."); continue; }
      for (const p of plan.patients) console.log(`  Paciente ${p.patientId}: ${p.photoIds.length} fotos (${p.photoIds.join(", ")})`);
      console.log(`  Total ${plan.photoIds.length} fotos. Para destruirlas tras revisarlas:`);
      console.log(`  npm run conservacion -- --operador "${operator}" --clinica ${c.id} --confirmar ${plan.fingerprint}`);
    } catch (e) {
      process.exitCode = 1;
      console.error(`[ERROR] ${c.name} (${c.id}): ${e instanceof Error ? e.message : e}`);
    }
  }
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
