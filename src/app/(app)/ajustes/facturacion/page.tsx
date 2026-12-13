import { requireCtx } from "@/lib/session";
import { getClinicBilling, updateClinicBilling } from "@/lib/clinic";
import { run, str, optStr } from "@/lib/actions";
import { formatIban } from "@/lib/swiss";
import { Flash } from "@/components/flash";

const BACK = "/ajustes/facturacion";

async function save(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await run(BACK, () =>
    updateClinicBilling(ctx, {
      name: str(form, "name"), street: str(form, "street"), houseNumber: optStr(form, "houseNumber"), postalCode: str(form, "postalCode"),
      town: str(form, "town"), country: str(form, "country"), iban: str(form, "iban"), vatNumber: optStr(form, "vatNumber"),
      paymentTermDays: str(form, "paymentTermDays"),
    }),
  );
}

/** Datos con los que la clínica factura: aparecen en cada factura y en su QR-factura. */
export default async function BillingSettings({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("settings.edit");
  const sp = await searchParams;
  const c = await getClinicBilling(ctx);
  const F = ({ label, name, v, hint, required = true }: { label: string; name: string; v?: string | number | null; hint?: string; required?: boolean }) => (
    <div>
      <label className="label">{label}</label>
      <input name={name} defaultValue={v ?? ""} className="input" required={required} />
      {hint && <p className="mt-0.5 text-xs text-stone-500">{hint}</p>}
    </div>
  );
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <Flash sp={sp} />
      <h1 className="text-xl font-semibold">Datos de facturación</h1>
      <p className="text-sm text-stone-600">Aparecen en cada factura y en su QR-factura. Las facturas ya emitidas no cambian: guardan una copia de estos datos.</p>
      <form action={save} className="card grid gap-3 md:grid-cols-2">
        <div className="md:col-span-2"><F label="Nombre de la clínica (como en el registro mercantil)" name="name" v={c.name} /></div>
        <F label="Calle" name="street" v={c.street} />
        <F label="Número" name="houseNumber" v={c.houseNumber} required={false} />
        <F label="Código postal" name="postalCode" v={c.postalCode} />
        <F label="Población" name="town" v={c.town} />
        <F label="País" name="country" v={c.country} hint="CH o LI" />
        <F label="Plazo de pago (días)" name="paymentTermDays" v={c.paymentTermDays} hint="Vencimiento = fecha de emisión + plazo" />
        <div className="md:col-span-2"><F label="IBAN o QR-IBAN" name="iban" v={c.iban ? formatIban(c.iban) : ""} hint="Cuenta suiza (CH) o de Liechtenstein (LI). Con QR-IBAN la factura lleva referencia QR; con IBAN normal, referencia ISO 11649 (RF)." /></div>
        <div className="md:col-span-2"><F label="Nº de IVA" name="vatNumber" v={c.vatNumber} required={false} hint="CHE-123.456.789 MWST. Obligatorio para cobrar IVA. Sin IVA: tratamientos curativos y los estéticos que hace el médico en persona; lo que hace enfermería o una esteticista lleva el 8,1 %." /></div>
        <button className="btn md:col-span-2">Guardar</button>
      </form>
    </div>
  );
}
