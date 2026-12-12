// Ajustes de la clínica que necesitan los módulos (la tabla Clinic es de la plataforma).
import { db } from "@/lib/db";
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
