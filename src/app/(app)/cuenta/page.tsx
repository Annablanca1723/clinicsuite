import { requireCtx, currentSession } from "@/lib/session";
import { changeOwnPassword } from "@/lib/users";
import { run, str } from "@/lib/actions";
import { BusinessError } from "@/lib/errors";
import { PASSWORD_MIN } from "@/lib/auth";
import { ROLE_LABEL } from "@/lib/rbac";
import { Flash } from "@/components/flash";

async function change(form: FormData) {
  "use server";
  const { ctx } = await requireCtx(undefined, { allowPasswordChangePending: true });
  const s = await currentSession();
  await run("/cuenta", async () => {
    if (str(form, "next") !== str(form, "repeat")) throw new BusinessError("Las dos contraseñas nuevas no coinciden");
    await changeOwnPassword(ctx, str(form, "current"), str(form, "next"), s?.id);
  });
}

export default async function Account({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { user } = await requireCtx(undefined, { allowPasswordChangePending: true });
  const sp = await searchParams;
  return (
    <div className="max-w-md space-y-6">
      <Flash sp={sp} />
      <h1 className="h1">Mi cuenta</h1>
      <p className="text-sm text-stone-600">{user.name} · {user.email} · {ROLE_LABEL[user.role]} · Doble factor activado</p>
      {user.mustChangePassword && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">
          Dirección te ha dado una contraseña inicial. Cámbiala para poder usar el programa.
        </div>
      )}
      <form action={change} className="card space-y-3">
        <h2 className="h2">Cambiar contraseña</h2>
        <input name="current" type="password" autoComplete="current-password" placeholder="Contraseña actual" className="input" required />
        <input name="next" type="password" autoComplete="new-password" minLength={PASSWORD_MIN} placeholder={`Nueva (mínimo ${PASSWORD_MIN} caracteres)`} className="input" required />
        <input name="repeat" type="password" autoComplete="new-password" minLength={PASSWORD_MIN} placeholder="Repite la nueva" className="input" required />
        <button className="btn w-full">Cambiar contraseña</button>
        <p className="text-xs text-stone-500">Se cerrarán tus sesiones abiertas en otros dispositivos.</p>
      </form>
    </div>
  );
}
