import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { login, LoginError, SESSION_HOURS } from "@/lib/auth";
import { COOKIE, clientIp, currentSession } from "@/lib/session";
import { str } from "@/lib/actions";

async function doLogin(form: FormData) {
  "use server";
  let token: string;
  try {
    token = await login(str(form, "email"), str(form, "password"), await clientIp());
  } catch (e) {
    redirect(`/login?error=${encodeURIComponent(e instanceof LoginError ? e.message : "Error al iniciar sesión")}`);
  }
  (await cookies()).set(COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_HOURS * 3600,
  });
  redirect("/");
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (await currentSession()) redirect("/");
  const { error } = await searchParams;
  return (
    <main className="flex min-h-screen items-center justify-center bg-brand-50 p-4">
      <form action={doLogin} className="card w-full max-w-sm space-y-4">
        <div>
          <div className="text-xl font-semibold text-brand-900">ClinicSuite</div>
          <p className="text-sm text-stone-500">Accede a tu clínica</p>
        </div>
        {error && <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}
        <div>
          <label className="label" htmlFor="email">Email</label>
          <input className="input" id="email" name="email" type="email" autoComplete="username" required />
        </div>
        <div>
          <label className="label" htmlFor="password">Contraseña</label>
          <input className="input" id="password" name="password" type="password" autoComplete="current-password" required />
        </div>
        <button className="btn w-full">Entrar</button>
        <p className="text-xs text-stone-400">Datos alojados en Suiza. Todos los accesos quedan registrados.</p>
      </form>
    </main>
  );
}
