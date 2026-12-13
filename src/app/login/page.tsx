import { redirect } from "next/navigation";
import { login, LoginError } from "@/lib/auth";
import { clientIp, currentSession, setSessionCookie } from "@/lib/session";
import { str } from "@/lib/actions";
import { AuthCard } from "@/components/auth-card";

async function doLogin(form: FormData) {
  "use server";
  let next: string;
  try {
    const r = await login(str(form, "email"), str(form, "password"), await clientIp());
    await setSessionCookie(r.token);
    next = r.needsEnrollment ? "/login/configurar" : "/login/codigo";
  } catch (e) {
    redirect(`/login?error=${encodeURIComponent(e instanceof LoginError ? e.message : "Error al iniciar sesión")}&t=${Date.now()}`);
  }
  redirect(next);
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const s = await currentSession();
  if (s?.mfaVerified) redirect("/");
  const { error } = await searchParams;
  return (
    <AuthCard title="Accede a tu clínica" error={error}>
      <form action={doLogin} className="space-y-4">
        <div>
          <label className="label" htmlFor="email">Email</label>
          <input className="input" id="email" name="email" type="email" autoComplete="username" required />
        </div>
        <div>
          <label className="label" htmlFor="password">Contraseña</label>
          <input className="input" id="password" name="password" type="password" autoComplete="current-password" required />
        </div>
        <button className="btn w-full">Continuar</button>
        <p className="text-xs text-stone-400">Datos alojados en Suiza. Todos los accesos quedan registrados.</p>
      </form>
    </AuthCard>
  );
}
