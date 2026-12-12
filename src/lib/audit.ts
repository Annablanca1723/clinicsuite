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

export async function listAudit(ctx: Ctx, actionPrefix?: string) {
  assertCan(ctx.role, "audit.view");
  await audit(ctx, "audit.view", "AuditLog", null, { filter: actionPrefix ?? null });
  const [logs, users] = await Promise.all([
    db.auditLog.findMany({
      where: { clinicId: ctx.clinicId, ...(actionPrefix && { action: { startsWith: actionPrefix } }) },
      orderBy: { createdAt: "desc" },
      take: 300,
    }),
    db.user.findMany({ where: { clinicId: ctx.clinicId }, select: { id: true, name: true } }),
  ]);
  return { logs, users: new Map(users.map((u) => [u.id, u.name])) };
}
