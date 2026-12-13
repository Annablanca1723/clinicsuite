// Ajustes de la clínica que necesitan los módulos (la tabla Clinic es de la plataforma).
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { assertCan } from "@/lib/rbac";
import { BusinessError } from "@/lib/errors";
import { compactIban, isValidPostalCode, isValidSwissIban, normalizeVatNumber } from "@/lib/swiss";
import type { Ctx } from "@/lib/context";

/** Meses que vale un consentimiento de tratamiento firmado en esta clínica (12 por defecto). */
export async function consentValidityMonths(ctx: Ctx): Promise<number> {
  const c = await db.clinic.findUniqueOrThrow({ where: { id: ctx.clinicId }, select: { consentValidityMonths: true } });
  return c.consentValidityMonths;
}

/** Fecha en que caduca algo firmado en `signedAt` que vale `months` meses (misma regla que la base de datos). */
export function addMonths(signedAt: Date, months: number): Date {
  const d = new Date(signedAt);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

// ---------- Datos de facturación de la clínica (dirección solo dirección) ----------

export const clinicBillingInput = z.object({
  name: z.string().trim().min(2, "Falta el nombre de la clínica").max(70),
  street: z.string().trim().min(1, "Falta la calle").max(70),
  houseNumber: z.string().trim().max(16).optional().nullable().transform((v) => v || null),
  postalCode: z.string().trim().min(1, "Falta el código postal").max(16),
  town: z.string().trim().min(1, "Falta la población").max(35),
  country: z.string().trim().toUpperCase().regex(/^(CH|LI)$/, "La clínica tiene que estar en Suiza o Liechtenstein").default("CH"),
  iban: z.string().transform(compactIban).refine(isValidSwissIban, "IBAN no válido: tiene que ser una cuenta suiza o de Liechtenstein (CH o LI)"),
  /** Inscrita en el IVA: con nº de IVA. No sujeta: sin nº de IVA y todo sin IVA. */
  vatRegistered: z.boolean(),
  vatNumber: z.string().trim().optional().nullable().transform((v, c) => {
    if (!v) return null;
    const n = normalizeVatNumber(v);
    if (!n) c.addIssue({ code: "custom", message: "Nº de IVA no válido: formato CHE-123.456.789 MWST (o TVA/IVA) con su dígito de control" });
    return n;
  }),
  paymentTermDays: z.coerce.number({ message: "El plazo de pago tiene que ser un número de días" })
    .int("El plazo de pago tiene que ser un número entero de días")
    .min(0, "El plazo de pago no puede ser negativo")
    .max(120, "El plazo de pago es de 120 días como mucho"),
}).transform((d, c) => {
  if (d.vatRegistered && !d.vatNumber) c.addIssue({ code: "custom", message: "Si está inscrita en el IVA, escribe el nº de IVA" });
  return d.vatRegistered ? d : { ...d, vatNumber: null };
});

/** Nombre de la clínica para textos dirigidos a la paciente (p. ej. la exportación legible). */
export async function clinicDisplayName(clinicId: string): Promise<string | undefined> {
  return (await db.clinic.findUnique({ where: { id: clinicId }, select: { name: true } }))?.name;
}

export async function getClinicBilling(ctx: Ctx) {
  assertCan(ctx, "settings.edit");
  return db.clinic.findUniqueOrThrow({
    where: { id: ctx.clinicId },
    select: { name: true, street: true, houseNumber: true, postalCode: true, town: true, country: true, iban: true, vatRegistered: true, vatNumber: true, paymentTermDays: true, canton: true, version: true },
  });
}

export const STALE_SETTINGS = "Otra persona ha cambiado estos ajustes mientras los editabas. Ahora ves sus cambios: revisa y vuelve a guardar los tuyos";

export async function updateClinicBilling(ctx: Ctx, input: z.input<typeof clinicBillingInput>, expectedVersion?: number) {
  assertCan(ctx, "settings.edit");
  const r = clinicBillingInput.safeParse(input);
  if (!r.success) throw new BusinessError(r.error.issues.map((i) => i.message).join(". "));
  const d = r.data;
  if (!isValidPostalCode(d.postalCode, d.country)) throw new BusinessError("El código postal no es válido");
  // Bloqueo optimista: solo si nadie los cambió desde que se abrieron (la versión la sube un trigger).
  const { count } = await db.clinic.updateMany({ where: { id: ctx.clinicId, ...(expectedVersion !== undefined && { version: expectedVersion }) }, data: d });
  if (count === 0) throw new BusinessError(STALE_SETTINGS);
  // Sin el IBAN en el registro (solo que cambió).
  await audit(ctx, "clinic.billing_update", "Clinic", ctx.clinicId, { vatRegistered: d.vatRegistered, vatNumber: !!d.vatNumber, paymentTermDays: d.paymentTermDays });
}

/** Lo que la caja necesita para emitir: datos de quien factura. Lanza si faltan. Sin permiso propio (lo usa la caja). */
export async function clinicIssuer(ctx: Ctx, tx: Prisma.TransactionClient = db) {
  const c = await tx.clinic.findUniqueOrThrow({
    where: { id: ctx.clinicId },
    select: { name: true, street: true, houseNumber: true, postalCode: true, town: true, country: true, iban: true, vatRegistered: true, vatNumber: true, paymentTermDays: true, canton: true },
  });
  if (!c.street || !c.postalCode || !c.town || !c.iban || !isValidSwissIban(c.iban)) {
    throw new BusinessError("Faltan los datos de facturación de la clínica (dirección e IBAN): dirección los completa en Ajustes › Facturación");
  }
  return { ...c, street: c.street, postalCode: c.postalCode, town: c.town, iban: compactIban(c.iban) };
}

/** ¿Está inscrita en el IVA? Si no, todo se factura sin IVA. Sin permiso propio (lo usa la caja). */
export async function clinicVatRegistered(clinicId: string, tx: Prisma.TransactionClient = db): Promise<boolean> {
  const c = await tx.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { vatRegistered: true } });
  return c.vatRegistered;
}

/** Idiomas de la factura impresa: los que admite la QR-factura (DE, FR, IT, EN). */
export const INVOICE_LANGUAGES = ["de", "fr", "it", "en"] as const;
export type InvoiceLanguage = (typeof INVOICE_LANGUAGES)[number];
export const INVOICE_LANGUAGE_LABEL: Record<InvoiceLanguage, string> = { de: "Alemán", fr: "Francés", it: "Italiano", en: "Inglés" };
export const isInvoiceLanguage = (v: unknown): v is InvoiceLanguage => typeof v === "string" && (INVOICE_LANGUAGES as readonly string[]).includes(v);

/** Idioma por defecto de la factura según el cantón; en el borrador se puede elegir otro (S3). */
export function invoiceLanguage(canton: string): "de" | "fr" | "it" {
  if (["GE", "VD", "NE", "JU"].includes(canton)) return "fr";
  if (canton === "TI") return "it";
  return "de";
}
