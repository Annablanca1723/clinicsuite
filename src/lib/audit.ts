import type { Prisma } from "@prisma/client";
import { db } from "./db";
import type { Ctx } from "./context";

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
