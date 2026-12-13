import { crc32, deflateSync } from "node:zlib";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import type { Ctx } from "@/lib/context";
import { sha256 } from "@/lib/crypto";
import { collectConsent, consentText } from "@/modules/clinical";

let n = 0;

/** Crea una clínica aislada con un usuario por rol, una sala, servicios y un inyectable con lote. */
export async function makeClinic() {
  n++;
  const tag = `${Date.now()}-${n}`;
  const clinic = await db.clinic.create({
    data: { name: `Clínica test ${tag}`, street: "Bahnhofstrasse", houseNumber: "1", postalCode: "8001", town: "Zürich", iban: "CH9300762011623852957", vatRegistered: true, vatNumber: "CHE-123.456.788 MWST" },
  });
  const roles: Role[] = ["OWNER", "DOCTOR", "NURSE", "THERAPIST", "RECEPTION"];
  const ctx = {} as Record<Role, Ctx>;
  const users = {} as Record<Role, { id: string }>;
  for (const role of roles) {
    const u = await db.user.create({
      data: {
        clinicId: clinic.id, role, name: role, email: `${role.toLowerCase()}-${tag}@test.ch`,
        passwordHash: "x", gln: role === "DOCTOR" ? "7601000000002" : null,
        ...(role === "DOCTOR" && { glnVerifiedAt: new Date(), glnVerifiedBy: "pruebas" }),
      },
    });
    users[role] = u;
    ctx[role] = { userId: u.id, clinicId: clinic.id, role, edition: clinic.edition, physician: role === "DOCTOR" };
  }
  const room = await db.room.create({ data: { clinicId: clinic.id, name: "Sala 1" } });
  const botox = await db.service.create({
    data: { clinicId: clinic.id, name: "Toxina botulínica 3 zonas", durationMin: 30, priceRappen: 45000, vatRateBp: 810, requiresDoctor: true, vatRule: "AESTHETIC" },
  });
  const facial = await db.service.create({
    data: { clinicId: clinic.id, name: "Limpieza facial", durationMin: 60, priceRappen: 15000, vatRateBp: 810 },
  });
  const consult = await db.service.create({
    data: { clinicId: clinic.id, name: "Consulta dermatológica", durationMin: 20, priceRappen: 9000, vatRateBp: 0, billingType: "TARDOC", tardocCode: "AA.00.0010", requiresDoctor: true },
  });
  const product = await db.product.create({
    data: { clinicId: clinic.id, name: "Toxina botulínica A 100U", unit: "UNIT", isInjectable: true, minStock: 100 },
  });
  const lot = await db.lot.create({
    data: { productId: product.id, lotNumber: `L-${tag}`, expiresAt: new Date(Date.now() + 200 * 86400_000), quantity: 100 },
  });
  const patient = await db.patient.create({ data: { clinicId: clinic.id, firstName: "Laura", lastName: "Meier", street: "Musterweg", houseNumber: "3", postalCode: "8004", town: "Zürich" } });
  return { clinic, ctx, users, room, services: { botox, facial, consult }, product, lot, patient };
}

/** Instituto de estética (edición BEAUTY): solo dirección, esteticista y recepción; sin nada médico. */
export async function makeBeautyClinic() {
  n++;
  const tag = `${Date.now()}-b${n}`;
  const clinic = await db.clinic.create({ data: { name: `Instituto test ${tag}`, edition: "BEAUTY" } });
  const ctx = {} as Record<"OWNER" | "THERAPIST" | "RECEPTION", Ctx>;
  for (const role of ["OWNER", "THERAPIST", "RECEPTION"] as const) {
    const u = await db.user.create({ data: { clinicId: clinic.id, role, name: role, email: `${role.toLowerCase()}-${tag}@test.ch`, passwordHash: "x" } });
    ctx[role] = { userId: u.id, clinicId: clinic.id, role, edition: "BEAUTY" };
  }
  const room = await db.room.create({ data: { clinicId: clinic.id, name: "Cabina 1" } });
  const facial = await db.service.create({ data: { clinicId: clinic.id, name: "Limpieza facial", durationMin: 60, priceRappen: 12000, vatRateBp: 810 } });
  const product = await db.product.create({ data: { clinicId: clinic.id, name: "Mascarilla hidratante", unit: "UNIT", minStock: 5 } });
  const patient = await db.patient.create({ data: { clinicId: clinic.id, firstName: "Sara", lastName: "Keller" } });
  return { clinic, ctx, room, services: { facial }, product, patient };
}

/** PNG RGBA como el del lienzo de la tablet: fondo transparente y, si `strokes`, una línea dibujada. */
export function signaturePng(strokes = true, width = 120, height = 40): string {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  if (strokes) {
    for (let x = 5; x < width - 5; x++) {
      const y = Math.round(height / 2 + Math.sin(x / 8) * 8);
      for (const dy of [0, 1]) raw[(y + dy) * (width * 4 + 1) + 1 + x * 4 + 3] = 255;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

export const SIGNATURE = signaturePng();

/**
 * Recoge un consentimiento como lo hace la pantalla: con la huella del texto mostrado y, por defecto,
 * el primer médico de la clínica como quien informó.
 */
export async function collect(ctx: Ctx, input: Omit<Parameters<typeof collectConsent>[1], "shownSha256"> & { shownSha256?: string }) {
  const t = await db.consentTemplate.findUniqueOrThrow({ where: { id: input.templateId } });
  const doctor = await db.user.findFirst({ where: { clinicId: ctx.clinicId, role: "DOCTOR" } });
  return collectConsent(ctx, { shownSha256: sha256(consentText(t)), informedById: doctor?.id ?? null, ...input });
}

/** La paciente firma en la tablet el consentimiento de tratamiento que cubre el inyectable de la clínica de prueba. */
export async function signTreatmentConsent(c: Awaited<ReturnType<typeof makeClinic>>, signedAt?: Date) {
  const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, productIds: [c.product.id], title: "Toxina botulínica", body: "Riesgos..." } });
  return db.consent.create({ data: { patientId: c.patient.id, templateId: t.id, textSnapshot: "x", textSha256: "x", signedByName: "Laura Meier", signatureData: "v1:firma", witnessUserId: c.users.NURSE.id, informedById: c.users.DOCTOR.id, signedAt } });
}
