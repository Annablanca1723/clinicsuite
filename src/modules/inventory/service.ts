import { Prisma, type ProductUnit } from "@prisma/client";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { decrypt, decryptOpt, encryptOpt } from "@/lib/crypto";
import { assertCan } from "@/lib/rbac";
import { BusinessError, NotFoundError } from "@/lib/errors";
import type { Ctx } from "@/lib/context";
import { fDate } from "@/lib/format";

type Tx = Prisma.TransactionClient;

export const EXPIRY_WARNING_DAYS = 60;

export async function listStock(ctx: Ctx) {
  assertCan(ctx, "stock.view");
  const products = await db.product.findMany({
    where: { clinicId: ctx.clinicId },
    include: { lots: { where: { quantity: { gt: 0 } }, orderBy: { expiresAt: "asc" } } },
    orderBy: { name: "asc" },
  });
  const soon = new Date(Date.now() + EXPIRY_WARNING_DAYS * 86400_000);
  const now = new Date();
  return products.map((p) => {
    const total = p.lots.reduce((s, l) => s.plus(l.quantity), new Prisma.Decimal(0));
    return {
      ...p,
      total,
      low: total.lessThan(p.minStock),
      lots: p.lots.map((l) => ({ ...l, expired: l.expiresAt < now, expiringSoon: l.expiresAt >= now && l.expiresAt < soon })),
    };
  });
}

/** Lotes utilizables para inyectar: con existencias y sin caducar, primero los que caducan antes. */
export async function usableLots(ctx: Ctx) {
  assertCan(ctx, "stock.view");
  return db.lot.findMany({
    where: { product: { clinicId: ctx.clinicId, isInjectable: true }, quantity: { gt: 0 }, expiresAt: { gt: new Date() } },
    include: { product: true },
    orderBy: [{ product: { name: "asc" } }, { expiresAt: "asc" }],
  });
}

export async function createProduct(
  ctx: Ctx,
  input: { name: string; brand?: string | null; unit: ProductUnit; isInjectable: boolean; minStock?: number; salePriceRappen?: number | null },
) {
  assertCan(ctx, "stock.edit");
  if (!input.name.trim()) throw new BusinessError("Falta el nombre");
  if (input.isInjectable && ctx.edition !== "MEDICAL") throw new BusinessError("Esta edición no gestiona inyectables");
  // Ronda 4 (265): «abc» llegaba como NaN y la base lo rechazaba con «Error inesperado».
  const minStock = input.minStock ?? 0;
  if (!Number.isFinite(minStock) || minStock < 0 || minStock > 1_000_000 || Math.abs(minStock * 100 - Math.round(minStock * 100)) > 1e-9) {
    throw new BusinessError("Stock mínimo no válido: escribe un número (por ejemplo 5 o 2,5), o déjalo vacío");
  }
  const name = input.name.trim();
  const brand = input.brand?.trim() || null;
  return db.$transaction(async (tx) => {
    // Un producto repetido parte el stock en dos y los avisos de mínimo dejan de cuadrar (ronda de 117 pruebas, 83).
    // Mismo nombre y marca, sin mirar mayúsculas ni acentos. El cerrojo evita que dos altas a la vez se cuelen.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('product:' || ${ctx.clinicId}))`;
    const dup = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Product"
      WHERE "clinicId" = ${ctx.clinicId}
        AND public.cs_unaccent(lower("name")) = public.cs_unaccent(lower(${name}))
        -- Misma marca, o una de las dos sin marca (el «Sérum» sin marca es el mismo que el «Sérum» de Lumen).
        AND (coalesce(public.cs_unaccent(lower("brand")), '') = coalesce(public.cs_unaccent(lower(${brand}::text)), '')
             OR "brand" IS NULL OR ${brand}::text IS NULL)
      LIMIT 1`;
    if (dup.length) throw new BusinessError("Ya hay un producto con ese nombre: registra la entrada en el que ya existe (si es otro, indica la marca de los dos)");
    const p = await tx.product.create({
      data: { ...input, name, brand, minStock, clinicId: ctx.clinicId },
    });
    await audit(ctx, "product.create", "Product", p.id, undefined, tx);
    return p;
  });
}

/** Máximo razonable de una cantidad de stock (la columna es Decimal(10,2)). */
const MAX_STOCK_QTY = 1_000_000;

/**
 * Cantidad de stock tecleada: número finito, como mucho 2 decimales y dentro de un límite razonable.
 * Sin esto, «abc» (NaN), 1e12 o Infinity llegaban a la base y salía «Error inesperado», y 1,234 se
 * redondeaba sin avisar (revisión PR 38, C2).
 */
function assertStockQuantity(value: number, what: string, opts: { allowNegative?: boolean } = {}): void {
  const ok = Number.isFinite(value) && Math.abs(value) <= MAX_STOCK_QTY && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
  if (!ok) throw new BusinessError(`${what} no válida: escribe un número con 2 decimales como mucho (por ejemplo 5 o 2,5) y menor de 1 000 000`);
  if (value === 0 || (!opts.allowNegative && value < 0)) throw new BusinessError(opts.allowNegative ? `${what} no puede ser cero` : `${what} debe ser mayor que cero`);
}

/** Día «AAAA-MM-DD» de una caducidad tal como se guarda (00:00 UTC de ese día). */
const expiryDay = (d: Date) => d.toISOString().slice(0, 10);

/** Entrada de mercancía. Si el lote ya existe, suma. */
export async function receiveLot(
  ctx: Ctx,
  input: { productId: string; lotNumber: string; expiresAt: Date; quantity: number; supplier?: string | null },
) {
  assertCan(ctx, "stock.edit");
  assertStockQuantity(input.quantity, "La cantidad");
  const lotNumber = input.lotNumber.trim();
  if (!lotNumber) throw new BusinessError("Falta el número de lote");
  // Ronda 4 (259): un lote que ya ha caducado no entra en el stock (no se puede usar y falsea las existencias).
  if (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime())) throw new BusinessError("Fecha de caducidad no válida");
  if (input.expiresAt.getTime() <= Date.now()) throw new BusinessError("Ese lote ya está caducado: no se registra como entrada. Revisa la fecha de caducidad");
  if (input.expiresAt.getTime() > Date.now() + 20 * 365.25 * 86_400_000) throw new BusinessError("Fecha de caducidad no válida (más de 20 años)");
  const product = await db.product.findFirst({ where: { id: input.productId, clinicId: ctx.clinicId } });
  if (!product) throw new NotFoundError("Producto");
  const qty = new Prisma.Decimal(input.quantity);

  try {
    return await db.$transaction(async (tx) => {
      // Si el lote ya existe, se mira el guardado, bloqueado, dentro de la transacción (revisión PR 38, C1):
      // un lote caducado no recibe mercancía, y una caducidad distinta de la guardada es un error de tecleo
      // (o un lote distinto) que no se puede ignorar en silencio.
      const existing = await tx.$queryRaw<{ id: string; expiresAt: Date }[]>`
        SELECT "id", "expiresAt" FROM "Lot" WHERE "productId" = ${product.id} AND "lotNumber" = ${lotNumber} FOR UPDATE`;
      let lot;
      if (existing.length) {
        const saved = existing[0];
        if (saved.expiresAt.getTime() <= Date.now()) throw new BusinessError(`El lote ${lotNumber} ya está caducado: no se le puede añadir mercancía`);
        if (expiryDay(saved.expiresAt) !== expiryDay(input.expiresAt)) {
          throw new BusinessError(`El lote ${lotNumber} ya existe con caducidad ${fDate(saved.expiresAt)}: revisa la fecha (si es otro lote, comprueba el número)`);
        }
        lot = await tx.lot.update({ where: { id: saved.id }, data: { quantity: { increment: qty } } });
      } else {
        lot = await tx.lot.create({ data: { productId: product.id, lotNumber, expiresAt: input.expiresAt, quantity: qty, supplier: input.supplier } });
      }
      await tx.stockMovement.create({ data: { lotId: lot.id, type: "RECEIPT", quantity: qty, userId: ctx.userId, reason: encryptOpt(input.supplier) } });
      await audit(ctx, "stock.receive", "Lot", lot.id, { product: product.name, lotNumber, quantity: input.quantity }, tx);
      return lot;
    });
  } catch (e) {
    // Dos entradas del mismo lote nuevo a la vez: la segunda choca con la clave única.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new BusinessError("Otra persona acaba de registrar este lote: vuelve a intentarlo");
    throw e;
  }
}

/** Ajuste de inventario (rotura, caducado, recuento). delta negativo resta. */
export async function adjustLot(ctx: Ctx, lotId: string, delta: number, reason: string) {
  assertCan(ctx, "stock.edit");
  if (!reason.trim()) throw new BusinessError("Indica el motivo del ajuste");
  assertStockQuantity(delta, "La cantidad del ajuste", { allowNegative: true });
  const lot = await db.lot.findFirst({ where: { id: lotId, product: { clinicId: ctx.clinicId } } });
  if (!lot) throw new NotFoundError("Lote");
  const d = new Prisma.Decimal(delta);
  if (lot.quantity.plus(d).isNegative()) throw new BusinessError("El ajuste dejaría el lote en negativo");
  await db.$transaction(async (tx) => {
    // Atómico: con dos ajustes a la vez, el que dejaría el lote en negativo no entra.
    const { count } = await tx.lot.updateMany({ where: { id: lotId, ...(d.isNegative() && { quantity: { gte: d.negated() } }) }, data: { quantity: { increment: d } } });
    if (count === 0) throw new BusinessError("El ajuste dejaría el lote en negativo");
    await tx.stockMovement.create({ data: { lotId, type: "ADJUSTMENT", quantity: d, reason: encryptOpt(reason.trim()), userId: ctx.userId } });
    // El motivo es texto libre (puede nombrar a una paciente): va cifrado en el movimiento, no en el registro.
    await audit(ctx, "stock.adjust", "Lot", lotId, { delta, hasReason: true }, tx);
  });
}

/**
 * Consumo de un lote inyectable en un paciente. Es la ÚNICA forma de que otro módulo
 * reste stock: comprueba que el producto es inyectable, que el lote no ha caducado y que
 * hay existencias, y deja el movimiento enlazado al registro de inyección.
 * Se llama dentro de la transacción de quien registra la inyección.
 */
export async function consumeForInjection(
  tx: Tx,
  ctx: Ctx,
  input: {
    lotId: string; quantity: Prisma.Decimal; injectionId: string;
    /** Corrección (F14): la caducidad se mira en la fecha de la inyección, no hoy. */
    administeredAt?: Date;
    /** Corrección hecha por un médico con un lote ya caducado ese día: se documenta lo real (C4). */
    allowExpired?: boolean;
  },
) {
  const lot = await tx.lot.findFirst({
    where: { id: input.lotId, product: { clinicId: ctx.clinicId } },
    include: { product: true },
  });
  if (!lot) throw new NotFoundError("Lote");
  if (!lot.product.isInjectable) throw new BusinessError("El producto no está marcado como inyectable");
  if (lot.expiresAt < (input.administeredAt ?? new Date()) && !input.allowExpired) throw new BusinessError(`El lote ${lot.lotNumber} está caducado`);
  // Descuento atómico: solo resta si hay existencias suficientes.
  const { count } = await tx.lot.updateMany({
    where: { id: lot.id, quantity: { gte: input.quantity } },
    data: { quantity: { decrement: input.quantity } },
  });
  if (count === 0) {
    throw new BusinessError(input.administeredAt
      ? `No queda suficiente en el lote ${lot.lotNumber}: registra antes un ajuste de stock de ese lote con su motivo`
      : `No queda suficiente en el lote ${lot.lotNumber}`);
  }
  await tx.stockMovement.create({
    data: { lotId: lot.id, type: "INJECTION", quantity: input.quantity.negated(), userId: ctx.userId, injectionId: input.injectionId },
  });
  return { lotNumber: lot.lotNumber, productName: lot.product.name };
}

/**
 * Devuelve al lote lo que consumió una inyección anulada (F14). Movimiento propio (INJECTION_REVERSAL) enlazado
 * a la inyección: no se borra el consumo original, los dos pasos quedan trazados. Solo una vez por inyección.
 */
export async function reverseInjectionConsumption(tx: Tx, ctx: Ctx, input: { injectionId: string }) {
  const consumed = await tx.stockMovement.findFirst({ where: { injectionId: input.injectionId, type: "INJECTION", lot: { product: { clinicId: ctx.clinicId } } } });
  if (!consumed) return null; // inyecciones antiguas sin movimiento: nada que devolver
  const quantity = consumed.quantity.negated();
  await tx.lot.update({ where: { id: consumed.lotId }, data: { quantity: { increment: quantity } } });
  await tx.stockMovement.create({ data: { lotId: consumed.lotId, type: "INJECTION_REVERSAL", quantity, userId: ctx.userId, reversedInjectionId: input.injectionId } });
  return { lotId: consumed.lotId, quantity };
}

/**
 * Retirada de lote: qué pacientes recibieron producto de este lote.
 * Es lo que pide Swissmedic o el fabricante ante una alerta.
 */
export async function lotRecall(ctx: Ctx, lotId: string, opts: { export?: boolean } = {}) {
  assertCan(ctx, "clinical.view");
  const lot = await db.lot.findFirst({
    where: { id: lotId, product: { clinicId: ctx.clinicId } },
    include: {
      product: true,
      movements: { orderBy: { createdAt: "asc" } },
      injections: {
        include: {
          patient: { select: { id: true, firstName: true, lastName: true, phone: true, email: true } },
          practitioner: { select: { name: true } },
          // Anuladas y corregidas siguen apareciendo, marcadas (F14, C5).
          void: { select: { reasons: true, createdAt: true, replacement: { select: { lot: { select: { lotNumber: true } } } } } },
        },
        orderBy: [{ administeredAt: "asc" }, { createdAt: "asc" }],
      },
    },
  });
  if (!lot) throw new NotFoundError("Lote");
  // Qué pacientes se vieron (ids internos): permite responder a «¿quién ha visto mis datos?».
  const patientIds = [...new Set(lot.injections.map((i) => i.patient.id))];
  await audit(ctx, opts.export ? "lot.recall_export" : "lot.recall_view", "Lot", lotId, { patients: patientIds.length, patientIds: patientIds.slice(0, 500) });
  return {
    ...lot,
    movements: lot.movements.map((m) => ({ ...m, reason: decryptOpt(m.reason) })),
    injections: lot.injections.map((i) => ({ ...i, zone: decrypt(i.zone) })),
  };
}

/** Producto de un lote de la clínica (para comprobar qué consentimiento lo cubre antes de inyectar). */
export async function lotProductId(ctx: Ctx, lotId: string) {
  const lot = await db.lot.findFirst({ where: { id: lotId, product: { clinicId: ctx.clinicId } }, select: { productId: true } });
  if (!lot) throw new NotFoundError("Lote");
  return lot.productId;
}
