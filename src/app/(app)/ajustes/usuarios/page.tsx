import type { Role } from "@prisma/client";
import { requireCtx } from "@/lib/session";
import { createUser, listUsers, resetUserMfa, resetUserPassword, setUserActive, setUserRole } from "@/lib/users";
import { run, str, optStr } from "@/lib/actions";
import { ROLE_LABEL } from "@/lib/rbac";
import { fDate } from "@/lib/format";
import { Flash } from "@/components/flash";

const BACK = "/ajustes/usuarios";
const ROLES = Object.keys(ROLE_LABEL) as Role[];

async function create(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await run(BACK, () =>
    createUser(ctx, {
      name: str(form, "name"), email: str(form, "email"), role: str(form, "role") as Role,
      gln: optStr(form, "gln"), initialPassword: str(form, "initialPassword"),
    }),
  );
}
async function toggle(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await run(BACK, () => setUserActive(ctx, str(form, "id"), str(form, "active") === "1"));
}
async function role(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await run(BACK, () => setUserRole(ctx, str(form, "id"), str(form, "role") as Role));
}
async function mfa(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await run(BACK, () => resetUserMfa(ctx, str(form, "id")));
}
async function password(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await run(BACK, () => resetUserPassword(ctx, str(form, "id"), str(form, "password")));
}

export default async function Users({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("settings.edit");
  const sp = await searchParams;
  const users = await listUsers(ctx);
  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <h1 className="h1">Usuarios</h1>
      <p className="text-sm text-stone-500">Cada persona tiene su propio acceso. Nunca compartáis usuarios: el registro de accesos tiene que saber quién hizo qué.</p>
      <section className="card">
        <table className="table">
          <thead><tr><th>Nombre</th><th>Rol</th><th>Doble factor</th><th>Estado</th><th>Acciones</th></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className={u.active ? "" : "opacity-50"}>
                <td>{u.name}<div className="text-xs text-stone-500">{u.email}{u.gln ? ` · GLN ${u.gln}` : ""} · desde {fDate(u.createdAt)}</div></td>
                <td>
                  {u.id === ctx.userId ? ROLE_LABEL[u.role] : (
                    <form action={role} className="flex gap-1">
                      <input type="hidden" name="id" value={u.id} />
                      <select name="role" defaultValue={u.role} className="input py-1">{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
                      <button className="btn-secondary px-2 py-1 text-xs">Cambiar</button>
                    </form>
                  )}
                </td>
                <td>{u.mfaConfigured ? <span className="text-emerald-700">Activado</span> : <span className="text-amber-700">Pendiente</span>}</td>
                <td>{u.active ? "Activo" : "De baja"}</td>
                <td className="space-y-1">
                  {u.id !== ctx.userId && (
                    <>
                      <form action={toggle}><input type="hidden" name="id" value={u.id} /><input type="hidden" name="active" value={u.active ? "0" : "1"} /><button className="text-xs underline">{u.active ? "Dar de baja" : "Reactivar"}</button></form>
                      {u.mfaConfigured && <form action={mfa}><input type="hidden" name="id" value={u.id} /><button className="text-xs underline">Restablecer doble factor (móvil perdido)</button></form>}
                      <form action={password} className="flex gap-1"><input type="hidden" name="id" value={u.id} /><input name="password" type="text" minLength={12} placeholder="Nueva contraseña inicial" className="input w-44 py-0.5 text-xs" required /><button className="text-xs underline">Poner</button></form>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <form action={create} className="card grid gap-2 md:grid-cols-3">
        <h2 className="h2 md:col-span-3">Nuevo usuario</h2>
        <input name="name" placeholder="Nombre y apellidos" className="input" required />
        <input name="email" type="email" placeholder="Email" className="input" required />
        <select name="role" className="input">{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
        <input name="gln" placeholder="GLN (solo médicos, 13 dígitos)" className="input" />
        <input name="initialPassword" type="text" minLength={12} placeholder="Contraseña inicial (mín. 12)" className="input" required />
        <button className="btn">Crear usuario</button>
        <p className="text-xs text-stone-500 md:col-span-3">Al entrar por primera vez tendrá que cambiar la contraseña y activar el doble factor.</p>
      </form>
    </div>
  );
}
