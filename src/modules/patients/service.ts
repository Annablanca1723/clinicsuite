import { Prisma } from "@prisma/client";
import { AHV_INVALID, normalizeAhv } from "@/lib/gs1";
import { z } from "zod";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decrypt, decryptOpt, encrypt, encryptOpt } from "@/lib/crypto";
import { assertCan, can } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import type { Ctx } from "@/lib/context";
import { isValidPostalCode } from "@/lib/swiss";

export const patientInput = z.object({
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  birthDate: z.coerce.date().optional().nullable(),
  sex: z.string().optional().nullable(),
  phone: z.string().trim().optional().nullable(),
  email: z.string().trim().email().optional().nullable().or(z.literal("").transform(() => null)),
  street: z.string().trim().max(70).optional().nullable(),
  houseNumber: z.string().trim().max(16).optional().nullable(),
  postalCode: z.string().trim().max(16).optional().nullable(),
  town: z.string().trim().max(35).optional().nullable(),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "País: código de dos letras (CH, DE…)").default("CH"),
  basicInsurance: z.boolean().default(false),
  insurer: z.string().optional().nullable(),
  insuranceNumber: z.string().optional().nullable(),
  ahvNumber: z.string().optional().nullable(),
  alerts: z.string().optional().nullable(),
  marketingConsent: z.boolean().default(false),
});
export type PatientInput = z.input<typeof patientInput>;

/** Una dirección a medias no sirve para facturar: o completa (calle, CP, población) o vacía. */
function checkAddress(d: { street?: string | null; postalCode?: string | null; town?: string | null; country: string }) {
  const any = !!(d.street || d.postalCode || d.town);
  if (!any) return;
  if (!d.street || !d.postalCode || !d.town) throw new BusinessError("La dirección necesita calle, código postal y población");
  if (!isValidPostalCode(d.postalCode, d.country)) throw new BusinessError("El código postal no es válido");
}

/** Como mucho tantas fichas por página: con miles de fichas, se pagina y se dice cuántas hay (nunca se corta en silencio). */
export const PATIENT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

/** Escapa los comodines de LIKE: «%» y «_» se buscan como texto (ronda de pruebas, 23). */
const likeEscape = (t: string) => t.replace(/[\\%_]/g, (c) => `\\${c}`);

/** «+41 79 123 45 67», «079/123.45.67»… → búsqueda por teléfono (solo cifras). */
function phoneDigits(q: string): string | null {
  if (!/^[\d\s+()./-]+$/.test(q)) return null;
  const d = q.replace(/\D/g, "");
  if (d.length < 3) return null;
  // «079 123…» (nacional) y «+41 79 123…» (internacional) son el mismo número: se busca sin el prefijo
  // (también con pocas cifras: «079 001» encuentra «+41 79 001 01 01»; revisión PR 22, B1).
  const t = q.trim();
  if (/^(?:\+|00)41/.test(t)) return d.replace(/^(?:0041|41)/, "") || null;
  if (t.startsWith("0") && d.length >= 3) return d.slice(1);
  return d;
}

export interface PatientSearchResult {
  rows: { id: string; firstName: string; lastName: string; birthDate: Date | null; phone: string | null; email: string | null }[];
  /** Cuántas fichas cumplen la búsqueda (todas, no solo las de esta página). */
  total: number;
  page: number;
  pageSize: number;
}

/**
 * Busca fichas de la clínica. Sin acentos ni diéresis («Muller» → «Müller»), por nombre completo en cualquier
 * orden («Laura Meier», «Meier Laura»), por teléfono (solo cifras) o por email; «%» y «_» son texto. Paginada,
 * con el total: la pantalla dice «hay N» en vez de cortar en silencio (ronda de pruebas 108/109).
 */
export async function searchPatients(ctx: Ctx, q = "", opts: { page?: number; pageSize?: number } = {}): Promise<PatientSearchResult> {
  assertCan(ctx, "patient.view");
  const term = q.trim().slice(0, 100);
  const pageSize = Math.min(Math.max(1, Math.floor(opts.pageSize ?? PATIENT_PAGE_SIZE)), MAX_PAGE_SIZE);
  const page = Math.max(1, Math.floor(Number.isFinite(opts.page) ? opts.page! : 1));
  const P = Prisma;

  const conds: Prisma.Sql[] = [P.sql`"clinicId" = ${ctx.clinicId}`];
  const digits = term ? phoneDigits(term) : null;
  if (digits) {
    conds.push(P.sql`cs_digits("phone") LIKE ${`%${digits}%`}`);
  } else if (term) {
    // Cada palabra tiene que aparecer (en nombre, apellidos o email), en cualquier orden.
    for (const word of term.split(/\s+/).filter(Boolean).slice(0, 5)) {
      conds.push(P.sql`cs_patient_search_text("firstName", "lastName", "email") LIKE ('%' || lower(cs_unaccent(${likeEscape(word)})) || '%')`);
    }
  }
  const where = P.join(conds, " AND ");
  const [rows, [{ count }]] = await Promise.all([
    db.$queryRaw<PatientSearchResult["rows"]>`
      SELECT "id", "firstName", "lastName", "birthDate", "phone", "email" FROM "Patient"
      WHERE ${where}
      ORDER BY lower("lastName"), lower("firstName"), "id"
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    db.$queryRaw<{ count: bigint }[]>`SELECT count(*)::bigint AS count FROM "Patient" WHERE ${where}`,
  ]);
  // Registro de lecturas: el término buscado puede ser un nombre, así que solo se guarda si hubo búsqueda.
  // Qué pacientes aparecieron (ids internos, como mucho una página); nunca el término buscado.
  await audit(ctx, "patient.list", "Patient", null, { search: !!term, count: rows.length, total: Number(count), page, patientIds: rows.map((r) => r.id) });
  return { rows, total: Number(count), page, pageSize };
}

/** Primera página de la búsqueda (para quien solo necesita las filas). */
export async function listPatients(ctx: Ctx, q = "") {
  return (await searchPatients(ctx, q)).rows;
}

export async function getPatient(ctx: Ctx, id: string) {
  assertCan(ctx, "patient.view");
  const p = await db.patient.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!p) throw new NotFoundError("Paciente");
  await audit(ctx, "patient.view", "Patient", id);
  const clinical = can(ctx, "clinical.view");
  return {
    ...p,
    insuranceNumber: decryptOpt(p.insuranceNumber),
    ahvNumber: decryptOpt(p.ahvNumber),
    // Las alertas médicas solo las ve personal clínico; el resto ve que existen.
    alerts: clinical ? decryptOpt(p.alerts) : null,
    hasAlerts: Boolean(p.alerts),
  };
}

/** Campos médicos o de seguro: la edición estética no los guarda (tampoco lo admite la base de datos). */
const MEDICAL_FIELDS = ["insurer", "insuranceNumber", "ahvNumber", "alerts"] as const;

/** Fecha de nacimiento y teléfono imposibles (ronda de 117 pruebas, 18 y 19). */
function checkPlausible(d: { birthDate?: Date | null; phone?: string | null }) {
  if (d.birthDate) {
    if (Number.isNaN(d.birthDate.getTime())) throw new BusinessError("La fecha de nacimiento no es válida");
    const todayZurich = new Date(`${new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" })}T00:00:00Z`);
    if (d.birthDate > todayZurich) throw new BusinessError("La fecha de nacimiento no puede ser futura");
    if (d.birthDate < new Date("1900-01-01T00:00:00Z")) throw new BusinessError("Revisa la fecha de nacimiento (anterior a 1900)");
  }
  if (d.phone) {
    const digits = d.phone.replace(/\D/g, "");
    if (!/^[+\d\s()./-]+$/.test(d.phone) || digits.length < 6 || digits.length > 15) {
      throw new BusinessError("El teléfono solo puede llevar cifras, espacios y + ( ) - / . (entre 6 y 15 cifras)");
    }
  }
}

function toData(ctx: Ctx, input: PatientInput) {
  const d = patientInput.parse(input);
  checkAddress(d);
  checkPlausible(d);
  if (ctx.edition === "BEAUTY") {
    if (d.basicInsurance || MEDICAL_FIELDS.some((f) => d[f]?.trim())) throw new BusinessError("Esta edición no guarda datos de salud ni de seguro");
    for (const f of MEDICAL_FIELDS) d[f] = null;
  }
  // AVS, nº de asegurado y caja solo si se factura al seguro básico (art. 153c LAVS). Sin esa marca no se
  // guardan, y quitarla los borra.
  if (!d.basicInsurance) d.insurer = d.insuranceNumber = d.ahvNumber = null;
  // Ronda de 117 pruebas, 27: con una cifra cambiada, la caja rechazaría la factura.
  if (d.ahvNumber?.trim()) {
    const ahv = normalizeAhv(d.ahvNumber);
    if (!ahv) throw new BusinessError(AHV_INVALID);
    d.ahvNumber = ahv;
  } else d.ahvNumber = null;
  return {
    ...d,
    insuranceNumber: encryptOpt(d.insuranceNumber),
    ahvNumber: encryptOpt(d.ahvNumber),
    alerts: encryptOpt(d.alerts),
  };
}

/**
 * Ficha repetida (ronda de 117 pruebas, 17): mismo nombre y apellidos (sin mayúsculas ni acentos) y misma fecha
 * de nacimiento, o sin fecha en una de las dos. Se avisa en vez de crear otra; si de verdad es otra persona con
 * el mismo nombre, se crea marcando «Es otra persona».
 */
export async function findDuplicatePatient(ctx: Ctx, d: { firstName: string; lastName: string; birthDate?: Date | null }) {
  const rows = await db.$queryRaw<{ id: string; birthDate: Date | null }[]>`
    SELECT "id", "birthDate" FROM "Patient"
    WHERE "clinicId" = ${ctx.clinicId}
      AND lower(public.cs_unaccent(trim("firstName"))) = lower(public.cs_unaccent(trim(${d.firstName})))
      AND lower(public.cs_unaccent(trim("lastName"))) = lower(public.cs_unaccent(trim(${d.lastName})))
      AND (${d.birthDate ?? null}::date IS NULL OR "birthDate" IS NULL OR "birthDate"::date = ${d.birthDate ?? null}::date)
    LIMIT 1`;
  return rows[0] ?? null;
}

export class DuplicatePatientError extends BusinessError {
  // El mensaje acaba en la dirección de la página (aviso tras el formulario): sin nombre ni fecha de nacimiento.
  constructor(public readonly existingId: string) {
    super("Ya hay una ficha con el mismo nombre y la misma fecha de nacimiento (o sin fecha). Búscala en la lista. Si es otra persona con el mismo nombre, marca «Es otra persona» y vuelve a crearla");
  }
}

export async function createPatient(ctx: Ctx, input: PatientInput, opts: { allowDuplicate?: boolean } = {}) {
  assertCan(ctx, "patient.edit");
  const data = toData(ctx, input);
  const dup = await findDuplicatePatient(ctx, data);
  if (dup && !opts.allowDuplicate) throw new DuplicatePatientError(dup.id);
  const p = await db.patient.create({ data: { ...data, clinicId: ctx.clinicId } });
  // «Es otra persona» queda en el registro con la ficha parecida (solo ids), para poder revisarlo después.
  await audit(ctx, "patient.create", "Patient", p.id, dup ? { allowDuplicate: true, similarTo: dup.id } : undefined);
  return p;
}

export const STALE_PATIENT = "Otra persona ha cambiado esta ficha mientras la editabas. Ahora ves sus cambios: revisa y vuelve a guardar los tuyos";

/**
 * Guardar la ficha. `expectedVersion` es la versión que se leyó al abrir el formulario (bloqueo optimista):
 * si otra persona guardó antes, no se pisa nada y se avisa. Sin ella (procesos internos), guarda sin comprobar.
 */
export async function updatePatient(ctx: Ctx, id: string, input: PatientInput, expectedVersion?: number) {
  assertCan(ctx, "patient.edit");
  const existing = await db.patient.findFirst({ where: { id, clinicId: ctx.clinicId } });
  if (!existing) throw new NotFoundError("Paciente");
  if (expectedVersion !== undefined && !Number.isInteger(expectedVersion)) throw new BusinessError(STALE_PATIENT);
  const data = toData(ctx, input);
  // Quien no ve alertas médicas no puede borrarlas sin querer al guardar el formulario.
  if (!can(ctx, "clinical.edit")) data.alerts = existing.alerts;
  // La versión se comprueba en la misma orden de escritura (la sube el trigger bump_version).
  const { count } = await db.patient.updateMany({
    where: { id, clinicId: ctx.clinicId, version: expectedVersion ?? existing.version },
    data,
  });
  if (count === 0) throw new BusinessError(STALE_PATIENT);
  const p = await db.patient.findUniqueOrThrow({ where: { id } });
  await audit(ctx, "patient.update", "Patient", id, { fields: Object.keys(input) });
  if (existing.basicInsurance && !data.basicInsurance) await audit(ctx, "patient.insurance_cleared", "Patient", id);
  return p;
}

// ---------- Anamnesis con versiones ----------

/**
 * `baseVersion` = la versión que la persona tenía en pantalla (0 si no había ninguna). Si entretanto otra persona
 * guardó otra, se rechaza: si no, la segunda versión «borraría» lo que escribió la primera (ronda de pruebas 221:
 * médico y enfermería a la vez → la alergia al látex desaparecía de la anamnesis vigente y de los avisos).
 */
export async function addAnamnesis(ctx: Ctx, patientId: string, answers: Record<string, unknown>, baseVersion: number) {
  assertCan(ctx, "clinical.edit");
  await assertPatient(ctx, patientId);
  // Una anamnesis en blanco no es «sin antecedentes»: pondría fecha nueva a la anamnesis sin que nadie haya
  // preguntado nada. Si la paciente no tiene nada que declarar, se escribe («Ninguna», «No»).
  if (!Object.values(answers).some((v) => typeof v === "string" ? v.trim() !== "" : v !== null && v !== undefined)) {
    throw new BusinessError("La anamnesis está vacía: rellena al menos una respuesta (si no tiene nada, escribe «Ninguna» o «No»)");
  }
  return db.$transaction(async (tx) => {
    // Se bloquea la ficha mientras se numera: dos anamnesis a la vez quedan como versiones seguidas,
    // nunca chocan («leer el máximo + 1» sin bloqueo daba «Error inesperado»).
    await tx.$queryRaw`SELECT "id" FROM "Patient" WHERE "id" = ${patientId} FOR UPDATE`;
    const last = await tx.anamnesis.findFirst({ where: { patientId }, orderBy: { version: "desc" } });
    // Obligatoria en todas las vías (revisión PR 36, O4): sin ella no hay forma de saber si se pisa otra versión.
    if (!Number.isInteger(baseVersion) || (last?.version ?? 0) !== baseVersion) {
      throw new BusinessError("Otra persona ha guardado la anamnesis mientras la tenías abierta. No se ha guardado lo tuyo: revisa la versión nueva y vuelve a escribir tus cambios");
    }
    const a = await tx.anamnesis.create({
      data: { patientId, version: (last?.version ?? 0) + 1, data: encrypt(JSON.stringify(answers)), createdById: ctx.userId },
    });
    await audit(ctx, "anamnesis.create", "Anamnesis", a.id, { patientId, version: a.version }, tx);
    return a;
  });
}

export async function listAnamneses(ctx: Ctx, patientId: string) {
  assertCan(ctx, "clinical.view");
  await assertPatient(ctx, patientId);
  const rows = await db.anamnesis.findMany({ where: { patientId }, orderBy: { version: "desc" } });
  await audit(ctx, "anamnesis.view", "Patient", patientId, { versions: rows.length });
  return rows.map((r) => ({ ...r, data: JSON.parse(decrypt(r.data)) as Record<string, unknown> }));
}

/** Comprueba que el paciente existe y es de esta clínica. Lo usan los demás módulos. */
export async function assertPatient(ctx: Ctx, patientId: string) {
  if (!patientId) throw new BusinessError("Elige una ficha de la lista (escribe parte del nombre y pulsa en ella)");
  const p = await db.patient.findFirst({ where: { id: patientId, clinicId: ctx.clinicId } });
  if (!p) throw new NotFoundError("Paciente");
  return p;
}

/** Para el fin de conservación: pacientes con una anamnesis registrada desde `since`. Sin usuario (uso de sistema). */
export async function patientsWithActivitySince(clinicId: string, since: Date): Promise<string[]> {
  const rows = await db.anamnesis.findMany({ where: { patient: { clinicId }, createdAt: { gte: since } }, select: { patientId: true }, distinct: ["patientId"] });
  return rows.map((r) => r.patientId);
}

/** Preguntas de la anamnesis que se muestran antes de inyectar (texto tal cual, sin interpretarlo). */
const WARNING_KEYS: Record<string, string> = {
  alergias: "Alergias", anticoagulantes: "Anticoagulantes", medicacion: "Medicación", embarazo: "Embarazo o lactancia",
  autoinmunes: "Enfermedades autoinmunes o neuromusculares", herpes: "Herpes labial recurrente", previos: "Tratamientos estéticos previos",
};

const fDay = new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });

/**
 * Lo que el personal clínico tiene que ver antes de inyectar: la alerta de la ficha, las respuestas anotadas de la
 * última anamnesis y su fecha, o que no hay ninguna. Solo reproduce lo registrado: no valora ni cruza datos
 * (finalidad prevista, ver CUMPLIMIENTO.md: no es apoyo a decisiones clínicas).
 */
export async function clinicalWarnings(ctx: Ctx, patientId: string): Promise<{ items: string[]; anamnesisVersion: number | null }> {
  assertCan(ctx, "clinical.view");
  const [p, last] = await Promise.all([
    db.patient.findFirst({ where: { id: patientId, clinicId: ctx.clinicId }, select: { alerts: true } }),
    db.anamnesis.findFirst({ where: { patientId, patient: { clinicId: ctx.clinicId } }, orderBy: { version: "desc" } }),
  ]);
  if (!p) throw new NotFoundError("Paciente");
  const items: string[] = [];
  const alerts = decryptOpt(p.alerts)?.trim();
  if (alerts) items.push(`Alerta: ${alerts}`);
  if (!last) {
    items.push("No hay anamnesis registrada");
  } else {
    items.push(`Última anamnesis: ${fDay.format(last.createdAt)} (versión ${last.version})`);
    const data = JSON.parse(decrypt(last.data)) as Record<string, unknown>;
    for (const [k, label] of Object.entries(WARNING_KEYS)) {
      const v = String(data[k] ?? "").trim();
      if (v && !/^(no|ninguna?|-)$/i.test(v)) items.push(`${label}: ${v}`);
    }
  }
  return { items, anamnesisVersion: last?.version ?? null };
}

/** Nombre y dirección de la paciente para la factura (se copian en la factura al emitirla). Solo para caja. */
export async function billingAddress(patientId: string, tx: Prisma.TransactionClient = db) {
  const p = await tx.patient.findUniqueOrThrow({
    where: { id: patientId },
    select: { firstName: true, lastName: true, street: true, houseNumber: true, postalCode: true, town: true, country: true },
  });
  const complete = !!(p.street && p.postalCode && p.town);
  return {
    name: `${p.firstName} ${p.lastName}`,
    address: complete ? { street: p.street!, houseNumber: p.houseNumber, postalCode: p.postalCode!, town: p.town!, country: p.country } : null,
  };
}

/** ¿Se le factura al seguro básico? (para TARDOC; sin esa marca la ficha no guarda caja ni AVS). */
export async function billsBasicInsurance(ctx: Ctx, patientId: string) {
  return (await db.patient.count({ where: { id: patientId, clinicId: ctx.clinicId, basicInsurance: true } })) > 0;
}

/** Datos de seguro (descifrados) para copiarlos en una factura TARDOC al emitirla. Solo para el módulo de caja. */
export async function insuranceForInvoice(patientId: string, tx: Prisma.TransactionClient = db) {
  const p = await tx.patient.findUniqueOrThrow({ where: { id: patientId }, select: { insurer: true, insuranceNumber: true, ahvNumber: true } });
  return { insurer: p.insurer, insuranceNumber: decryptOpt(p.insuranceNumber), ahvNumber: decryptOpt(p.ahvNumber) };
}

/** Nombres de fichas por id, para mostrar el registro de accesos de forma legible (solo de la clínica). */
export async function patientNames(ctx: Ctx, ids: string[]) {
  assertCan(ctx, "patient.view");
  const unique = [...new Set(ids)].slice(0, 500);
  if (!unique.length) return new Map<string, string>();
  const rows = await db.patient.findMany({ where: { clinicId: ctx.clinicId, id: { in: unique } }, select: { id: true, firstName: true, lastName: true } });
  return new Map(rows.map((r) => [r.id, `${r.lastName}, ${r.firstName}`]));
}
