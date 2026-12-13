import { EDITION_INFO } from "@/lib/edition";
import { pageFault } from "@/lib/blocks";
import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { createPatient, listPatients } from "@/modules/patients";
import { can } from "@/lib/rbac";
import { runOnce, str, optStr } from "@/lib/actions";
import { fDate } from "@/lib/format";
import { Flash } from "@/components/flash";

async function create(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("patient.edit");
  await runOnce(form, ctx, "/pacientes", () =>
    createPatient(ctx, {
      firstName: str(form, "firstName"),
      lastName: str(form, "lastName"),
      birthDate: optStr(form, "birthDate"),
      phone: optStr(form, "phone"),
      email: optStr(form, "email"),
      marketingConsent: form.get("marketingConsent") === "on",
    }),
    (p) => `/pacientes/${p.id}`,
  );
}

export default async function Patients({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("patient.view");
  await pageFault("pacientes");
  const sp = await searchParams;
  const patients = await listPatients(ctx, sp.q ?? "");
  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <h1 className="h1">{EDITION_INFO[ctx.edition].clients}</h1>
      <form className="flex max-w-md gap-2">
        <input name="q" defaultValue={sp.q} placeholder="Buscar por nombre, teléfono o email" className="input" />
        <button className="btn-secondary">Buscar</button>
      </form>
      <div className="grid gap-6 lg:grid-cols-3">
        <section className="card lg:col-span-2">
          <table className="table">
            <thead><tr><th>Nombre</th><th>Nacimiento</th><th>Teléfono</th><th>Email</th></tr></thead>
            <tbody>
              {patients.map((p) => (
                <tr key={p.id}>
                  <td><Link className="text-brand-700 hover:underline" href={`/pacientes/${p.id}`}>{p.lastName}, {p.firstName}</Link></td>
                  <td>{fDate(p.birthDate)}</td>
                  <td>{p.phone}</td>
                  <td>{p.email}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {patients.length === 0 && <p className="text-sm text-stone-500">Sin resultados.</p>}
        </section>
        {can(ctx, "patient.edit") && (
          <form action={create} className="card space-y-3">
            <h2 className="h2">Nueva ficha</h2>
            <input name="firstName" placeholder="Nombre" className="input" required />
            <input name="lastName" placeholder="Apellidos" className="input" required />
            <div><label className="label">Fecha de nacimiento</label><input type="date" name="birthDate" className="input" /></div>
            <input name="phone" placeholder="Móvil (+41…)" className="input" />
            <input name="email" type="email" placeholder="Email" className="input" />
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="marketingConsent" /> Acepta comunicaciones comerciales</label>
            <button className="btn w-full">Crear ficha</button>
          </form>
        )}
      </div>
    </div>
  );
}
