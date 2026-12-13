// Datos de demostración (ficticios), solo para desarrollo:
//  · «Clínica Lumen»: edición médica (ClinicSuite).
//  · «Instituto Aura»: edición estética sin datos de salud (SalonSuite).
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { encrypt, sha256 } from "../src/lib/crypto";

const db = new PrismaClient();
const PASSWORD = process.env.DEMO_PASSWORD ?? "Lumen-demo-2026!";
// Secreto de doble factor COMPARTIDO por los usuarios de la demo, para poder probar y para las
// pruebas automáticas. Añádelo a tu app de códigos como clave manual. Nunca en producción.
export const DEMO_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("No sembrar datos de demo en producción");
  await seedBeauty();
  if (await db.clinic.findFirst({ where: { name: "Clínica Lumen" } })) {
    console.log("La demo médica ya existe.");
    return;
  }
  const clinic = await db.clinic.create({ data: {
    name: "Clínica Lumen", canton: "ZH", vatRegistered: true, vatNumber: "CHE-123.456.788 MWST",
    // Datos de ejemplo (IBAN de demostración de la guía de la QR-factura): no es una cuenta real.
    street: "Bahnhofstrasse", houseNumber: "12", postalCode: "8001", town: "Zürich", iban: "CH4431999123000889012", paymentTermDays: 30,
  } });
  const hash = await bcrypt.hash(PASSWORD, 12);
  const mk = (name: string, email: string, role: "OWNER" | "DOCTOR" | "NURSE" | "THERAPIST" | "RECEPTION", gln?: string) =>
    db.user.create({ data: { clinicId: clinic.id, name, email, role, passwordHash: hash, gln, ...(gln && { glnVerifiedAt: new Date(), glnVerifiedBy: "demo" }), totpSecret: encrypt(DEMO_TOTP_SECRET) } });

  const owner = await mk("Dra. Elena Brunner", "direccion@lumen.demo", "OWNER", "7601000000019");
  const doctor = await mk("Dr. Marc Weber", "medico@lumen.demo", "DOCTOR", "7601000000002");
  const nurse = await mk("Sara Huber", "enfermeria@lumen.demo", "NURSE");
  const therapist = await mk("Nina Rossi", "estetica@lumen.demo", "THERAPIST");
  await mk("Lea Frei", "recepcion@lumen.demo", "RECEPTION");

  const [sala1, sala2] = await Promise.all([
    db.room.create({ data: { clinicId: clinic.id, name: "Consulta 1" } }),
    db.room.create({ data: { clinicId: clinic.id, name: "Cabina láser" } }),
  ]);

  const svc = (name: string, durationMin: number, chf: number, extra: object = {}) =>
    db.service.create({ data: { clinicId: clinic.id, name, durationMin, priceRappen: chf * 100, ...extra } });
  // IVA de los tratamientos estéticos: sin IVA si los hace el médico en persona, 8,1 % si no (src/lib/vat.ts).
  const botox = await svc("Toxina botulínica (3 zonas)", 30, 450, { requiresDoctor: true, vatRule: "AESTHETIC" });
  const filler = await svc("Ácido hialurónico labios (1 ml)", 45, 550, { requiresDoctor: true, vatRule: "AESTHETIC" });
  const facial = await svc("HydraFacial", 60, 220);
  await svc("Depilación láser piernas", 60, 290, { vatRule: "AESTHETIC" });
  const consult = await svc("Consulta dermatológica (seguro básico)", 20, 90, {
    requiresDoctor: true, vatRateBp: 0, billingType: "TARDOC", tardocCode: "AA.00.0010",
  });

  const tox = await db.product.create({ data: { clinicId: clinic.id, name: "Toxina botulínica A 100U", brand: "Ejemplo", unit: "UNIT", isInjectable: true, minStock: 200 } });
  const ha = await db.product.create({ data: { clinicId: clinic.id, name: "Ácido hialurónico 1 ml", brand: "Ejemplo", unit: "ML", isInjectable: true, minStock: 5 } });
  await db.product.create({ data: { clinicId: clinic.id, name: "Crema reparadora post-láser", unit: "PIECE", minStock: 10, salePriceRappen: 3900 } });
  const day = 86400_000;
  const lotA = await db.lot.create({ data: { productId: tox.id, lotNumber: "C4521A", expiresAt: new Date(Date.now() + 40 * day), quantity: 100, supplier: "Distribuidor X" } });
  await db.lot.create({ data: { productId: tox.id, lotNumber: "C4610B", expiresAt: new Date(Date.now() + 300 * day), quantity: 200, supplier: "Distribuidor X" } });
  await db.lot.create({ data: { productId: ha.id, lotNumber: "HA-88231", expiresAt: new Date(Date.now() + 400 * day), quantity: 4, supplier: "Distribuidor Y" } });
  for (const l of await db.lot.findMany({ where: { product: { clinicId: clinic.id } } })) {
    await db.stockMovement.create({ data: { lotId: l.id, type: "RECEIPT", quantity: l.quantity, userId: nurse.id, reason: l.supplier ? encrypt(l.supplier) : null } });
  }

  await db.consentTemplate.createMany({
    data: [
      { clinicId: clinic.id, productIds: [tox.id], title: "Tratamiento con toxina botulínica", body: "He sido informada de la naturaleza del tratamiento, sus alternativas, efectos esperados y riesgos (hematomas, asimetría, ptosis palpebral transitoria, cefalea). He podido hacer preguntas. Texto de ejemplo: revisar con asesoría legal." },
      { clinicId: clinic.id, productIds: [ha.id], title: "Relleno con ácido hialurónico", body: "He sido informada de los riesgos (inflamación, hematomas, nódulos, oclusión vascular muy infrecuente) y de los cuidados posteriores. Texto de ejemplo: revisar con asesoría legal." },
      { clinicId: clinic.id, kind: "PHOTOS", title: "Uso de fotografías clínicas", body: "Autorizo la toma de fotografías para mi historia clínica. Su uso con otros fines requiere un consentimiento aparte." },
    ],
  });

  const people = [
    ["Laura", "Meier", "+41 79 111 22 33", "Alergia a la lidocaína"],
    ["Sofia", "Keller", "+41 78 222 33 44", null],
    ["Mia", "Schmid", "+41 76 333 44 55", null],
    ["Julia", "Fischer", "+41 79 444 55 66", "Anticoagulantes (Xarelto)"],
    ["Andrea", "Baumann", "+41 77 555 66 77", null],
  ] as const;
  const patients: { id: string }[] = [];
  for (const [firstName, lastName, phone, alerts] of people) {
    patients.push(await db.patient.create({
      data: {
        clinicId: clinic.id, firstName, lastName, phone, email: `${firstName.toLowerCase()}@ejemplo.ch`,
        street: "Musterweg", houseNumber: String(patients.length + 1), postalCode: "8004", town: "Zürich",
        birthDate: new Date(1985 + patients.length * 3, patients.length, 10), alerts: alerts ? encrypt(alerts) : null,
        marketingConsent: true,
        // Solo quien factura al seguro básico tiene caja y AVS (art. 153c LAVS): aquí, Julia Fischer (consulta TARDOC).
        ...(lastName === "Fischer" && { basicInsurance: true, insurer: "CSS", ahvNumber: encrypt("756.9217.0769.85") }),
      },
    }));
  }

  const today = new Date(); today.setHours(0, 0, 0, 0);
  const at = (h: number, m = 0) => new Date(today.getTime() + (h * 60 + m) * 60_000);
  const appt = (i: number, who: string, s: { id: string; durationMin: number }, h: number, m = 0, roomId?: string) =>
    db.appointment.create({
      data: { clinicId: clinic.id, patientId: patients[i].id, practitionerId: who, serviceId: s.id, roomId, startsAt: at(h, m), endsAt: new Date(at(h, m).getTime() + s.durationMin * 60_000), status: "CONFIRMED" },
    });
  await appt(0, doctor.id, botox, 9, 0, sala1.id);
  await appt(1, doctor.id, filler, 10, 0, sala1.id);
  await appt(2, therapist.id, facial, 9, 30, sala2.id);
  await appt(3, owner.id, consult, 11, 0);
  await appt(4, doctor.id, botox, 14, 0, sala1.id);

  // Historial: una inyección de hace un mes con el lote que caduca pronto, con el consentimiento que firmó ese día.
  const toxTemplate = await db.consentTemplate.findFirstOrThrow({ where: { clinicId: clinic.id, title: "Tratamiento con toxina botulínica" } });
  const toxText = `${toxTemplate.title} (v${toxTemplate.version})\n\n${toxTemplate.body}`;
  const pastConsent = await db.consent.create({
    data: {
      patientId: patients[1].id, templateId: toxTemplate.id, textSnapshot: toxText, textSha256: sha256(toxText), signedByName: "Sofia Keller",
      signatureData: encrypt("firma de demostración"), witnessUserId: nurse.id, informedById: doctor.id, signedAt: new Date(Date.now() - 30 * day - 3600_000),
    },
  });
  // Inyección de hace un mes: dato histórico de demostración (como una importación). La base solo admite
  // fechas de administración pasadas en una corrección, así que se escribe con los triggers parados un momento.
  const pastAt = new Date(Date.now() - 30 * day);
  await db.$executeRawUnsafe(`ALTER TABLE "InjectionRecord" DISABLE TRIGGER USER`);
  let past;
  try {
    past = await db.injectionRecord.create({
      data: { patientId: patients[1].id, practitionerId: doctor.id, lotId: lotA.id, zone: encrypt("glabela"), quantity: 20, consentId: pastConsent.id, administeredAt: pastAt, createdAt: pastAt },
    });
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "InjectionRecord" ENABLE TRIGGER USER`);
  }
  await db.lot.update({ where: { id: lotA.id }, data: { quantity: { decrement: 20 } } });
  await db.stockMovement.create({ data: { lotId: lotA.id, type: "INJECTION", quantity: -20, userId: doctor.id, injectionId: past.id } });

  console.log(`Demo creada. Usuarios (contraseña: ${PASSWORD}; doble factor: clave ${DEMO_TOTP_SECRET} en tu app de códigos):`);
  for (const u of await db.user.findMany({ where: { clinicId: clinic.id } })) console.log(`  ${u.role.padEnd(10)} ${u.email}`);
}

/** Instituto de estética: agenda, clientas, stock y caja. Nada médico (la base de datos no lo admitiría). */
async function seedBeauty() {
  if (await db.clinic.findFirst({ where: { name: "Instituto Aura" } })) return;
  const clinic = await db.clinic.create({ data: { name: "Instituto Aura", canton: "ZH", edition: "BEAUTY", retentionYears: 10, street: "Seestrasse", houseNumber: "5", postalCode: "8002", town: "Zürich", iban: "CH9300762011623852957" } });
  const hash = await bcrypt.hash(PASSWORD, 12);
  const mk = (name: string, email: string, role: "OWNER" | "THERAPIST" | "RECEPTION") =>
    db.user.create({ data: { clinicId: clinic.id, name, email, role, passwordHash: hash, totpSecret: encrypt(DEMO_TOTP_SECRET) } });
  const owner = await mk("Carla Meier", "direccion@aura.demo", "OWNER");
  const therapist = await mk("Mia Graf", "estetica@aura.demo", "THERAPIST");
  await mk("Lena Bauer", "recepcion@aura.demo", "RECEPTION");
  const cabin = await db.room.create({ data: { clinicId: clinic.id, name: "Cabina 1" } });
  const svc = (name: string, durationMin: number, chf: number) =>
    db.service.create({ data: { clinicId: clinic.id, name, durationMin, priceRappen: chf * 100, vatRateBp: 810 } });
  const facial = await svc("Limpieza facial", 60, 120);
  const nails = await svc("Manicura semipermanente", 45, 65);
  await svc("Depilación piernas completas", 45, 80);
  await db.product.create({ data: { clinicId: clinic.id, name: "Sérum vitamina C", unit: "PIECE", minStock: 4, salePriceRappen: 5900 } });
  const clients = [];
  for (const [firstName, lastName] of [["Julia", "Steiner"], ["Anna", "Fischer"], ["Sofia", "Moser"]]) {
    clients.push(await db.patient.create({ data: { clinicId: clinic.id, firstName, lastName, phone: "+41 79 000 00 00", marketingConsent: true } }));
  }
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const at = (h: number) => new Date(today.getTime() + h * 3600_000);
  for (const [i, s, h, who] of [[0, facial, 10, therapist.id], [1, nails, 11, therapist.id], [2, nails, 15, owner.id]] as const) {
    await db.appointment.create({ data: { clinicId: clinic.id, patientId: clients[i].id, practitionerId: who, serviceId: s.id, roomId: cabin.id, startsAt: at(h), endsAt: new Date(at(h).getTime() + s.durationMin * 60_000), status: "CONFIRMED" } });
  }
  console.log("Demo estética creada (Instituto Aura): direccion@aura.demo, estetica@aura.demo, recepcion@aura.demo");
}

main().finally(() => db.$disconnect());
