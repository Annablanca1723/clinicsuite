import type { Prisma } from "@prisma/client";
import { db } from "./db";
import type { Ctx } from "./context";
import { assertCan } from "./rbac";

type Tx = Prisma.TransactionClient;

export async function audit(
  ctx: Ctx,
  action: string,
  entity: string,
  entityId?: string | null,
  detail?: Prisma.InputJsonValue,
  tx: Tx = db,
) {
  await tx.auditLog.create({
    data: { clinicId: ctx.clinicId, userId: ctx.userId, action, entity, entityId, detail, ip: ctx.ip ?? null },
  });
}

/** Acción de sistema (script de operaciones, tarea programada): sin usuario, con el operador en el detalle. */
export async function auditSystem(
  clinicId: string,
  action: string,
  entity: string,
  entityId: string | null,
  detail: Prisma.InputJsonValue,
  tx: Tx = db,
) {
  await tx.auditLog.create({ data: { clinicId, userId: null, action, entity, entityId, detail } });
}

export const AUDIT_PAGE_SIZE = 100;

/**
 * Registro de accesos con filtros (ronda de 117 pruebas, 107 y 115): por día (hora de Zúrich), persona y tipo de
 * acción, de 100 en 100 hacia atrás (cursor por id: rápido con millones de filas y sin saltarse ninguna).
 */
export async function listAudit(
  ctx: Ctx,
  f: { action?: string | null; from?: Date | null; to?: Date | null; userId?: string | null; before?: bigint | null } = {},
) {
  assertCan(ctx, "audit.view");
  await audit(ctx, "audit.view", "AuditLog", null, {
    filter: f.action ?? null, from: f.from?.toISOString() ?? null, to: f.to?.toISOString() ?? null, userId: f.userId ?? null,
  });
  const [rows, users] = await Promise.all([
    db.auditLog.findMany({
      where: {
        clinicId: ctx.clinicId,
        ...(f.action && { action: { startsWith: f.action } }),
        ...(f.userId && { userId: f.userId }),
        ...((f.from || f.to) && { createdAt: { ...(f.from && { gte: f.from }), ...(f.to && { lt: f.to }) } }),
        ...(f.before != null && { id: { lt: f.before } }),
      },
      orderBy: { id: "desc" },
      take: AUDIT_PAGE_SIZE + 1,
    }),
    db.user.findMany({ where: { clinicId: ctx.clinicId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const logs = rows.slice(0, AUDIT_PAGE_SIZE);
  return {
    logs,
    next: rows.length > AUDIT_PAGE_SIZE ? logs[logs.length - 1].id : null,
    users: new Map(users.map((u) => [u.id, u.name])),
  };
}
