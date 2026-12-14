// Alta de la PRIMERA persona de dirección de una clínica, y reemisión de acceso cuando no queda
// nadie de dirección que pueda hacerlo desde la aplicación. Solo se usa desde scripts/alta-direccion.ts,
// con acceso al servidor, y siempre deja constancia en el registro de accesos con el nombre del operador.
import { z } from "zod";
import { physicianFlag } from "./rbac";
import { GLN_INVALID, isValidGln } from "./gs1";
import { db } from "./db";
import { hashPassword, newActivation } from "./auth";
import { readableCode } from "./codes";
import { BusinessError } from "./errors";

const operatorSchema = z.string().trim().min(3, "Indica quién hace el alta (nombre del operador)");

const bootstrapInput = z.object({
  clinicName: z.string().trim().min(2),
  canton: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Cantón: dos letras, p. ej. ZH"),
  name: z.string().trim().min(2),
  email: z.string().trim().toLowerCase().email(),
  operator: operatorSchema,
  // Obligatoria y sin valor por defecto: una clínica médica dada de alta como estética no podría guardar su historia.
  edition: z.enum(["medica", "estetica"], { message: "Edición: medica o estetica" }),
  // Solo si quien dirige es médico (médico-director): con GLN ve historias e inyecta; sin GLN, no (secreto médico).
  gln: z.string().trim().regex(/^\d{13}$/, "El GLN tiene 13 dígitos").refine(isValidGln, GLN_INVALID).optional().or(z.literal("").transform(() => undefined)),
  // Con GLN: qué se comprobó en MedReg (nombre, profesión «Médico/a», GLN). Lo escribe quien lo comprobó.
  medreg: z.string().trim().max(300).optional(),
});

const MEDREG_NOTE =
  "La nota de MedReg sigue un formato fijo: --medreg \"MedReg 2026-12-13: <nombre tal como sale en MedReg>, Médica|Médico, autorización ZH|ninguna\" (fecha de la consulta, de los últimos 7 días)";

/**
 * Nota de la comprobación en MedReg con formato fijo (revisión PR 29): fecha de la consulta (no futura, de los
 * últimos 7 días), nombre tal como sale en MedReg, profesión médica y cantón de la autorización de ejercicio.
 * Así, quien revise el registro puede repetir la consulta y ver lo mismo.
 */
export function checkMedregNote(note: string | undefined, now = new Date()): string {
  const m = /^MedReg (\d{4}-\d{2}-\d{2}): ([^,]{3,120}), (Médica|Médico), autorización ([A-Z]{2}|ninguna)$/.exec((note ?? "").trim());
  if (!m) throw new BusinessError(MEDREG_NOTE);
  const day = new Date(`${m[1]}T12:00:00Z`);
  const age = now.getTime() - day.getTime();
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== m[1] || age < -86400_000 || age > 7 * 86400_000) throw new BusinessError(MEDREG_NOTE);
  return m[0];
}

/** Contraseña inicial aleatoria y legible (≈80 bits), válida 72 h. */
const initialPassword = () => readableCode(4);

export async function bootstrapOwner(input: z.input<typeof bootstrapInput>) {
  const d = bootstrapInput.parse(input);
  // Candado: en producción no se da de alta ningún instituto (edición estética) hasta que exista el borrado
  // de datos de clientas (art. 6.4 nLPD; revisión PR 9, M1). Quitarlo es parte de la PR que lo construya.
  if (d.edition === "estetica" && process.env.NODE_ENV === "production") {
    throw new BusinessError("La edición estética aún no admite clientas reales: falta el borrado de datos de clientas (ver CUMPLIMIENTO.md, sección 0)");
  }
  if (d.gln && d.edition !== "medica") throw new BusinessError("El GLN solo tiene sentido en la edición médica");
  // Revisión PR 28, G1: el GLN abre la historia clínica; solo cuenta si alguien lo ha comprobado en MedReg.
  if (d.gln) checkMedregNote(d.medreg);
  if (await db.user.findUnique({ where: { email: d.email } })) throw new BusinessError("Ese email ya tiene cuenta. Usa --reemitir.");
  const password = initialPassword();
  const passwordHash = await hashPassword(password, [d.email, d.name]);
  const act = newActivation();
  const { clinic, user } = await db.$transaction(async (tx) => {
    const edition = d.edition === "medica" ? "MEDICAL" : "BEAUTY";
    // Conservación: médica 20 años (art. 128a CO); estética 10 (libros y facturas, art. 958f CO).
    const clinic = await tx.clinic.create({ data: { name: d.clinicName, canton: d.canton, edition, retentionYears: edition === "MEDICAL" ? 20 : 10 } });
    const user = await tx.user.create({
      data: {
        clinicId: clinic.id, name: d.name, email: d.email, role: "OWNER", gln: d.gln ?? null,
        ...(d.gln && { glnVerifiedAt: new Date(), glnVerifiedBy: `${d.operator}: ${d.medreg}` }),
        passwordHash, mustChangePassword: true, passwordSetAt: new Date(),
        activationCodeHash: act.hash, activationExpiresAt: act.expiresAt,
      },
    });
    await tx.auditLog.create({
      data: { clinicId: clinic.id, userId: null, action: "ops.owner_bootstrap", entity: "User", entityId: user.id, detail: { operator: d.operator, edition: clinic.edition, physician: !!d.gln } },
    });
    if (d.gln) {
      await tx.auditLog.create({
        data: { clinicId: clinic.id, userId: null, action: "user.physician_granted", entity: "User", entityId: user.id, detail: { via: "ops.owner_bootstrap", operator: d.operator, medreg: d.medreg! } },
      });
    }
    return { clinic, user };
  });
  return { clinicId: clinic.id, userId: user.id, initialPassword: password, activationCode: act.code };
}

/**
 * Reemite contraseña inicial y código de activación (borra doble factor, códigos de recuperación y
 * sesiones). Para quien no puede entrar y no hay otra persona de dirección activa que lo haga.
 */
export async function reissueAccess(email: string, operator: string) {
  const op = operatorSchema.parse(operator);
  const user = await db.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user || !user.active) throw new BusinessError("No hay ninguna cuenta activa con ese email");
  // Solo para dirección, y solo si no queda NADIE más de dirección activo: en cualquier otro caso
  // se restablece desde la aplicación (Ajustes › Usuarios), con sus propios controles.
  if (user.role !== "OWNER") throw new BusinessError("Solo se reemite el acceso de dirección. El resto lo restablece dirección desde Ajustes › Usuarios");
  const otherOwners = await db.user.count({ where: { clinicId: user.clinicId, role: "OWNER", active: true, id: { not: user.id } } });
  if (otherOwners > 0) {
    throw new BusinessError("Hay otra persona de dirección activa: que lo restablezca desde Ajustes › Usuarios");
  }
  const password = initialPassword();
  const passwordHash = await hashPassword(password, [user.email, user.name]);
  const act = newActivation();
  await db.$transaction([
    db.user.update({
      where: { id: user.id },
      data: {
        totpSecret: null, totpLastStep: null, passwordHash, mustChangePassword: true, passwordSetAt: new Date(),
        activationCodeHash: act.hash, activationExpiresAt: act.expiresAt,
        // Revisión PR 29 (recomendación): como en Ajustes › Usuarios, unas credenciales nuevas suspenden el acceso
        // de médico-director hasta que soporte lo confirme de nuevo con la persona (verificar:gln).
        glnVerifiedAt: null, glnVerifiedBy: null,
      },
    }),
    db.recoveryCode.deleteMany({ where: { userId: user.id } }),
    db.session.deleteMany({ where: { userId: user.id } }),
    db.auditLog.create({
      data: { clinicId: user.clinicId, userId: null, action: "ops.access_reissued", entity: "User", entityId: user.id, detail: { operator: op } },
    }),
    ...(physicianFlag(user)
      ? [db.auditLog.create({ data: { clinicId: user.clinicId, userId: null, action: "user.physician_suspended", entity: "User", entityId: user.id, detail: { via: "ops.access_reissued", operator: op } } })]
      : []),
  ]);
  return { userId: user.id, initialPassword: password, activationCode: act.code };
}

const verifyInput = z.object({
  email: z.string().trim().toLowerCase().email(),
  operator: operatorSchema,
  medreg: z.string().trim().max(300),
  // Solo para poner el GLN a dirección (médico-director); a un médico ya se lo puso dirección al darlo de alta.
  gln: z.string().trim().refine(isValidGln, GLN_INVALID).optional(),
});

/**
 * Operaciones (`npm run verificar:gln`): comprueba el GLN en MedReg y concede el acceso de médico.
 * Queda en el registro (`user.physician_granted`) y se avisa en la página de inicio a dirección y médicos.
 * Solo para rol médico o dirección: enfermería o recepción nunca son «médico» aunque tengan GLN.
 */
export async function verifyPhysicianGln(input: z.input<typeof verifyInput>) {
  const d = verifyInput.parse(input);
  checkMedregNote(d.medreg);
  const u = await db.user.findUnique({ where: { email: d.email }, include: { clinic: { select: { edition: true } } } });
  if (!u) throw new BusinessError("No hay ninguna cuenta con ese email");
  if (u.role !== "DOCTOR" && u.role !== "OWNER") throw new BusinessError("Solo se comprueba el GLN de un médico o de dirección (médico-director)");
  if (u.clinic.edition !== "MEDICAL") throw new BusinessError("El GLN solo tiene sentido en la edición médica");
  const gln = d.gln ?? u.gln;
  if (!gln) throw new BusinessError("Esta cuenta no tiene GLN: pásalo con --gln");
  if (u.gln && d.gln && u.gln !== d.gln) throw new BusinessError(`La cuenta ya tiene otro GLN (${u.gln}): revisa cuál es el bueno antes de cambiarlo`);
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: u.id }, data: { gln, glnVerifiedAt: new Date(), glnVerifiedBy: `${d.operator}: ${d.medreg}` } });
    await tx.auditLog.create({
      data: { clinicId: u.clinicId, userId: null, action: "user.physician_granted", entity: "User", entityId: u.id, detail: { via: "ops.verify_gln", operator: d.operator, medreg: d.medreg } },
    });
    await tx.session.deleteMany({ where: { userId: u.id } }); // el acceso nuevo se aplica al volver a entrar
  });
  return { userId: u.id, name: u.name, gln };
}
