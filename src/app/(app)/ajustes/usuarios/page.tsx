import type { Role } from "@prisma/client";
import { redirect } from "next/navigation";
import { requireCtx } from "@/lib/session";
import { clearNotice, readNotice, setNotice } from "@/lib/auth";
import { createUser, listUsers, resetUserMfa, resetUserPassword, setUserActive, setUserRole } from "@/lib/users";
import { runOnce, str, optStr } from "@/lib/actions";
import { EDITION_ROLES, ROLE_LABEL, physicianFlag } from "@/lib/rbac";
import { fDate } from "@/lib/format";
import { Flash } from "@/components/flash";

const BACK = "/ajustes/usuarios";

async function create(form: FormData) {
  "use server";
  const { ctx, sessionId } = await requireCtx("settings.edit");
  await runOnce(form, ctx, BACK, async () => {
    const r = await createUser(ctx, {
      name: str(form, "name"), email: str(form, "email"), role: str(form, "role") as Role,
      gln: optStr(form, "gln"), initialPassword: str(form, "initialPassword"),
    });
    await setNotice(sessionId, `activacion|${r.user.name}|${r.activationCode}`);
  });
}
async function hideNotice() {
  "use server";
  const { sessionId } = await requireCtx("settings.edit");
  await clearNotice(sessionId);
  redirect(`${BACK}?t=${Date.now()}`);
}
async function toggle(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await runOnce(form, ctx, BACK, () => setUserActive(ctx, str(form, "id"), str(form, "active") === "1"));
}
async function role(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await runOnce(form, ctx, BACK, () => setUserRole(ctx, str(form, "id"), str(form, "role")));
}
async function mfa(form: FormData) {
  "use server";
  const { ctx, sessionId } = await requireCtx("settings.edit");
  await runOnce(form, ctx, BACK, async () => {
    const r = await resetUserMfa(ctx, str(form, "id"), str(form, "password"));
    await setNotice(sessionId, `activacion|${str(form, "name")}|${r.activationCode}`);
  });
}
async function password(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("settings.edit");
  await runOnce(form, ctx, BACK, () => resetUserPassword(ctx, str(form, "id"), str(form, "password")));
}

export default async function Users({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx, sessionId } = await requireCtx("settings.edit");
  const sp = await searchParams;
  const users = await listUsers(ctx);
  const notice = await readNotice(sessionId);
  const [kind, noticeName, activation] = notice?.split("|") ?? [];
  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <h1 className="h1">Usuarios</h1>
      {kind === "activacion" && activation && (
        <div className="rounded-lg border-2 border-brand-600 bg-white p-4">
          <div className="text-sm">Código de activación para <b>{noticeName}</b> (válido 72 h):</div>
          <div data-testid="activation-code" className="my-2 font-mono text-2xl tracking-widest">{activation}</div>
          <div className="text-xs text-stone-600">Entrégalo <b>en persona</b> junto con la contraseña inicial. Sin este código no se puede activar el móvil.</div>
          <form action={hideNotice} className="mt-2"><button className="btn">Ya lo he anotado, ocultar</button></form>
        </div>
      )}
      <p className="text-sm text-stone-500">Cada persona tiene su propio acceso. Nunca compartáis usuarios: el registro de accesos tiene que saber quién hizo qué.</p>
      <section className="card">
        <table className="table">
          <thead><tr><th>Nombre</th><th>Rol</th><th>Doble factor</th><th>Estado</th><th>Acciones</th></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className={u.active ? "" : "opacity-50"}>
                <td>{u.name}<div className="text-xs text-stone-500">{u.email}{u.gln ? ` · GLN ${u.gln}` : ""}{u.gln && (u.role === "DOCTOR" || u.role === "OWNER") && !physicianFlag(u) ? (u.glnVerifiedAt ? " · comprobación en MedReg caducada: soporte tiene que repetirla (no ve historias)" : " · pendiente de comprobar en MedReg (no ve historias)") : ""} · desde {fDate(u.createdAt)}</div></td>
                <td>
                  {u.id === ctx.userId ? ROLE_LABEL[u.role] : (
                    <form action={role} className="flex gap-1">
                      <input type="hidden" name="id" value={u.id} />
                      <select name="role" defaultValue={u.role} className="input py-1">{EDITION_ROLES[ctx.edition].map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
                      <button className="btn-secondary px-2 py-1 text-xs">Cambiar</button>
                    </form>
                  )}
                </td>
                <td>{u.mfaConfigured ? <span className="text-emerald-700">Activado</span> : <span className="text-amber-700">Pendiente{u.activationExpiresAt && u.activationExpiresAt < new Date() ? " (código caducado)" : ""}</span>}</td>
                <td>{u.active ? "Activo" : "De baja"}</td>
                <td className="space-y-1">
                  {u.id !== ctx.userId && (
                    <>
                      <form action={toggle}><input type="hidden" name="id" value={u.id} /><input type="hidden" name="active" value={u.active ? "0" : "1"} /><button className="text-xs underline">{u.active ? "Dar de baja" : "Reactivar"}</button></form>
                      <details className="text-xs"><summary className="cursor-pointer underline">Restablecer doble factor (móvil perdido)</summary>
                        <form action={mfa} className="mt-1 flex gap-1"><input type="hidden" name="id" value={u.id} /><input type="hidden" name="name" value={u.name} /><input name="password" type="text" minLength={12} placeholder="Contraseña inicial nueva" className="input w-44 py-0.5 text-xs" required /><button className="underline">Restablecer</button></form>
                      </details>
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
        <select name="role" className="input" defaultValue="RECEPTION">{EDITION_ROLES[ctx.edition].map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
        {ctx.edition === "MEDICAL" && <input name="gln" placeholder="GLN (solo médicos, 13 dígitos)" title="El médico verá historias cuando soporte compruebe su GLN en MedReg. El GLN de dirección (médico-director) lo pone soporte." className="input" />}
        <input name="initialPassword" type="text" minLength={12} placeholder="Contraseña inicial (mín. 12)" className="input" required />
        <button className="btn">Crear usuario</button>
        <p className="text-xs text-stone-500 md:col-span-3">Se genera un código de activación. Entrega en persona la contraseña inicial y el código: caducan en 72 h. Al entrar tendrá que activar el doble factor y cambiar la contraseña.</p>
      </form>
    </div>
  );
}
