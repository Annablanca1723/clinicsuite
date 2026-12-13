// Concede el acceso de médico DESPUÉS de comprobar el GLN en MedReg (https://www.healthreg-public.admin.ch/medreg):
// que exista, que la profesión sea «Médico/a» y que el nombre coincida con la cuenta. Revisión PR 28, G1.
// Uso (en el servidor, con DATABASE_URL de producción):
//   npm run verificar:gln -- --email medico@clinica.ch --operador "Nombre de quien lo hace" --medreg "MedReg 2026-12-13: Weber Marc, Médico, autorización ZH"
//   npm run verificar:gln -- --email direccion@clinica.ch --gln 7601000000002 --operador "…" --medreg "…"   (médico-director)
//   npm run verificar:gln -- --revisar   (GLN pendientes, comprobaciones caducadas o que caducan en 30 días, y fichas con un AVS que no cumple)
// La comprobación vale 365 días: hay que repetirla cada año (una autorización de ejercicio se puede retirar).
// Queda en el registro de accesos de la clínica y se avisa en la página de inicio a dirección y médicos.
import { parseArgs } from "node:util";
import { verifyPhysicianGln } from "../src/lib/bootstrap";
import { db } from "../src/lib/db";
import { decryptOpt } from "../src/lib/crypto";
import { normalizeAhv } from "../src/lib/gs1";
import { GLN_VERIFICATION_VALID_MS, physicianFlag } from "../src/lib/rbac";

async function review() {
  // Pendientes, caducadas y las que caducan en los próximos 30 días (para repetirlas a tiempo).
  const soon = new Date(Date.now() - GLN_VERIFICATION_VALID_MS + 30 * 86400_000);
  const pending = await db.user.findMany({
    where: { role: { in: ["DOCTOR", "OWNER"] }, gln: { not: null }, active: true, OR: [{ glnVerifiedAt: null }, { glnVerifiedAt: { lt: soon } }] },
    select: { email: true, role: true, gln: true, glnVerifiedAt: true, clinic: { select: { name: true } } },
    orderBy: { glnVerifiedAt: { sort: "asc", nulls: "first" } },
  });
  console.log(`\nGLN por comprobar en MedReg (sin comprobar, caducados o que caducan en 30 días): ${pending.length}`);
  for (const u of pending) {
    const state = !u.glnVerifiedAt ? "pendiente" : physicianFlag(u) ? `caduca el ${new Date(u.glnVerifiedAt.getTime() + GLN_VERIFICATION_VALID_MS).toISOString().slice(0, 10)}` : "CADUCADA (no ve historias)";
    console.log(`  ${u.clinic.name} · ${u.email} · ${u.role} · GLN ${u.gln} · ${state}`);
  }
  // AVS antiguos (antes de la PR 28 no se comprobaba el dígito): la ficha no se vuelve a guardar sin corregirlo,
  // y la factura TARDOC tampoco sale. Solo se listan ids: el AVS es un dato personal.
  let bad = 0;
  for (let cursor: string | undefined; ; ) {
    const rows = await db.patient.findMany({
      where: { ahvNumber: { not: null } }, select: { id: true, clinicId: true, ahvNumber: true },
      orderBy: { id: "asc" }, take: 500, ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    });
    if (!rows.length) break;
    for (const p of rows) {
      const ahv = decryptOpt(p.ahvNumber);
      if (ahv && !normalizeAhv(ahv)) { bad++; console.log(`  AVS no válido: clínica ${p.clinicId} · ficha ${p.id}`); }
    }
    cursor = rows[rows.length - 1].id;
  }
  console.log(`Fichas con un AVS que no cumple: ${bad}\n`);
}

async function main() {
  const { values: v } = parseArgs({
    options: { email: { type: "string" }, operador: { type: "string" }, medreg: { type: "string" }, gln: { type: "string" }, revisar: { type: "boolean" } },
  });
  if (v.revisar) return review();
  const r = await verifyPhysicianGln({ email: v.email ?? "", operator: v.operador ?? "", medreg: v.medreg ?? "", gln: v.gln });
  console.log(`\nAcceso de médico concedido a ${r.name} (GLN ${r.gln}). Queda en el registro y se avisa en la clínica.\n`);
}

main()
  .catch((e) => {
    const zodIssues = e?.name === "ZodError" ? (e.issues as { message: string }[]) : null;
    console.error(zodIssues ? zodIssues.map((i) => `Error: ${i.message}`).join("\n") : e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
