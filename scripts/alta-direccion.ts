// Uso (en el servidor, con DATABASE_URL y CLINICAL_DATA_KEY de producción):
//   npm run alta:direccion -- --clinica "Clínica X" --edicion medica|estetica --canton ZH --nombre "Dra. Ana Pérez" --email ana@clinica.ch --operador "Nombre de quien lo hace" [--gln 7601000000002 --medreg "MedReg 13/12/2026: Dra. Ana Pérez, Médica, GLN coincide"]
//   (--gln solo si quien dirige es médico, comprobado ANTES en MedReg: sin GLN, dirección no ve historias clínicas ni inyecta)
//   npm run alta:direccion -- --reemitir ana@clinica.ch --operador "Nombre de quien lo hace"
// Muestra UNA vez la contraseña inicial y el código de activación (caducan en 72 h). Se entregan en persona,
// por separado si es posible. Queda constancia en el registro de accesos de la clínica.
import { parseArgs } from "node:util";
import { bootstrapOwner, reissueAccess } from "../src/lib/bootstrap";
import { db } from "../src/lib/db";

async function main() {
  const { values: v } = parseArgs({
    options: {
      clinica: { type: "string" }, edicion: { type: "string" }, canton: { type: "string" }, nombre: { type: "string" },
      email: { type: "string" }, operador: { type: "string" }, reemitir: { type: "string" }, gln: { type: "string" }, medreg: { type: "string" },
    },
  });
  const r = v.reemitir
    ? await reissueAccess(v.reemitir, v.operador ?? "")
    : await bootstrapOwner({ clinicName: v.clinica ?? "", canton: v.canton ?? "", edition: (v.edicion ?? "") as "medica", name: v.nombre ?? "", email: v.email ?? "", operator: v.operador ?? "", gln: v.gln, medreg: v.medreg });
  console.log("\nAcceso creado. Entrégalo en persona; no lo envíes por email ni chat.");
  console.log(`  Contraseña inicial:   ${r.initialPassword}`);
  console.log(`  Código de activación: ${r.activationCode}`);
  console.log("  Caducan en 72 horas. Al entrar se activa el doble factor y se cambia la contraseña.\n");
}

main()
  .catch((e) => {
    const zodIssues = e?.name === "ZodError" ? (e.issues as { message: string }[]) : null;
    console.error(zodIssues ? zodIssues.map((i) => `Error: ${i.message}`).join("\n") : e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
