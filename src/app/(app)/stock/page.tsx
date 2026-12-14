import Link from "next/link";
import { pageFault } from "@/lib/blocks";
import type { ProductUnit } from "@prisma/client";
import { requireCtx } from "@/lib/session";
import { adjustLot, createProduct, listStock, receiveLot } from "@/modules/inventory";
import { can } from "@/lib/rbac";
import { runOnce, str, optStr } from "@/lib/actions";
import { fDate, parseIsoDay, UNIT_LABEL } from "@/lib/format";
import { Flash } from "@/components/flash";

async function newProduct(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("stock.edit");
  await runOnce(form, ctx, "/stock", () =>
    createProduct(ctx, {
      name: str(form, "name"), brand: optStr(form, "brand"), unit: str(form, "unit") as ProductUnit,
      isInjectable: form.get("isInjectable") === "on", minStock: Number(str(form, "minStock").replace(",", ".") || 0),
    }),
  );
}

/** «AAAA-MM-DD» del formulario, guardado como siempre (00:00 UTC de ese día); una fecha imposible da Invalid Date. */
function expiryDate(raw: string): Date {
  const d = parseIsoDay(raw);
  return d ? new Date(`${d}T00:00:00Z`) : new Date(NaN);
}

async function receive(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("stock.edit");
  await runOnce(form, ctx, "/stock", () =>
    receiveLot(ctx, {
      productId: str(form, "productId"), lotNumber: str(form, "lotNumber"), expiresAt: expiryDate(str(form, "expiresAt")),
      quantity: Number(str(form, "quantity").replace(",", ".")), supplier: optStr(form, "supplier"),
    }),
  );
}

async function adjust(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("stock.edit");
  await runOnce(form, ctx, "/stock", () => adjustLot(ctx, str(form, "lotId"), Number(str(form, "delta").replace(",", ".")), str(form, "reason")));
}

export default async function Stock({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("stock.view");
  await pageFault("stock");
  const sp = await searchParams;
  const products = await listStock(ctx);
  const edit = can(ctx, "stock.edit");
  const recall = can(ctx, "clinical.view");

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <h1 className="h1">Stock y lotes</h1>
      <section className="card">
        <table className="table">
          <thead><tr><th>Producto</th><th>Existencias</th><th>Lotes (primero el que caduca antes)</th></tr></thead>
          <tbody>
            {products.map((p) => (
              <tr key={p.id}>
                <td className="font-medium">{p.name}{p.brand && <div className="text-xs text-stone-500">{p.brand}</div>}{p.isInjectable && <span className="badge bg-brand-100 text-brand-900">Inyectable</span>}</td>
                <td className={p.low ? "font-medium text-amber-700" : ""}>{p.total.toString()} {UNIT_LABEL[p.unit]}{p.low && <div className="text-xs">bajo mínimo ({p.minStock.toString()})</div>}</td>
                <td>
                  <ul className="space-y-1">
                    {p.lots.map((l) => (
                      <li key={l.id} className="flex flex-wrap items-center gap-2">
                        {recall ? <Link className="text-brand-700 underline" href={`/stock/lote/${l.id}`}>{l.lotNumber}</Link> : l.lotNumber}
                        <span>{l.quantity.toString()} {UNIT_LABEL[p.unit]}</span>
                        <span className={l.expired ? "text-red-700" : l.expiringSoon ? "text-amber-700" : "text-stone-500"}>cad. {fDate(l.expiresAt)}{l.expired && " (caducado)"}</span>
                        {edit && (
                          <form action={adjust} className="flex gap-1">
                            <input type="hidden" name="lotId" value={l.id} />
                            <input name="delta" placeholder="±" className="input w-16 py-0.5" required />
                            <input name="reason" placeholder="Motivo" className="input w-28 py-0.5" required />
                            <button className="btn-secondary px-2 py-0.5 text-xs">Ajustar</button>
                          </form>
                        )}
                      </li>
                    ))}
                    {p.lots.length === 0 && <li className="text-stone-400">Sin existencias</li>}
                  </ul>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {edit && (
        <div className="grid gap-6 lg:grid-cols-2">
          <form action={receive} className="card grid gap-2 md:grid-cols-2">
            <h2 className="h2 md:col-span-2">Entrada de mercancía</h2>
            <select name="productId" className="input md:col-span-2" required>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <input name="lotNumber" placeholder="Nº de lote" className="input" required />
            <div><input type="date" name="expiresAt" className="input" required /><span className="text-xs text-stone-500">Caducidad</span></div>
            <input name="quantity" placeholder="Cantidad" inputMode="decimal" className="input" required />
            <input name="supplier" placeholder="Proveedor" className="input" />
            <button className="btn md:col-span-2">Registrar entrada</button>
          </form>
          <form action={newProduct} className="card grid gap-2 md:grid-cols-2">
            <h2 className="h2 md:col-span-2">Nuevo producto</h2>
            <input name="name" placeholder="Nombre" className="input md:col-span-2" required />
            <input name="brand" placeholder="Marca" className="input" />
            <select name="unit" className="input">
              {ctx.edition === "MEDICAL"
                ? <><option value="UNIT">Unidades (toxina)</option><option value="ML">ml (rellenos)</option><option value="PIECE">Piezas</option></>
                : <><option value="PIECE">Piezas</option><option value="ML">ml</option><option value="UNIT">Unidades</option></>}
            </select>
            <input name="minStock" placeholder="Stock mínimo" inputMode="decimal" className="input" />
            {ctx.edition === "MEDICAL" && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="isInjectable" /> Es inyectable (exige lote)</label>}
            <button className="btn md:col-span-2">Crear producto</button>
          </form>
        </div>
      )}
    </div>
  );
}
