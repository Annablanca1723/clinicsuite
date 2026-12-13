import { redirect } from "next/navigation";
import { LoginError, verifyMfa } from "@/lib/auth";
import { clientIp, currentSession, sessionToken, setSessionCookie } from "@/lib/session";
import { str } from "@/lib/actions";
import { AuthCard } from "@/components/auth-card";

async function check(form: FormData) {
  "use server";
  try {
    await setSessionCookie(await verifyMfa((await sessionToken()) ?? "", str(form, "code"), await clientIp()));
  } catch (e) {
    const msg = e instanceof LoginError ? e.message : "Error al comprobar el código";
    redirect(msg.includes("Vuelve a iniciar") ? `/login?error=${encodeURIComponent(msg)}&t=${Date.now()}` : `/login/codigo?error=${encodeURIComponent(msg)}&t=${Date.now()}`);
  }
  redirect("/");
}

export default async function CodePage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.mfaVerified) redirect("/");
  if (!s.user.totpSecret) redirect("/login/configurar");
  const { error } = await searchParams;
  return (
    <AuthCard title="Código de verificación" subtitle="Abre tu app de códigos (Google o Microsoft Authenticator) y escribe los 6 dígitos de ClinicSuite." error={error}>
      <form action={check} className="space-y-4">
        <input name="code" autoComplete="one-time-code" maxLength={16} autoFocus required className="input text-center text-2xl tracking-[0.3em]" aria-label="Código" />
        <button className="btn w-full">Entrar</button>
        <p className="text-xs text-stone-500">¿Sin el móvil? Escribe uno de tus códigos de recuperación (XXXX-XXXX-XXXX). Si no los tienes, pide a dirección que restablezca tu doble factor.</p>
      </form>
    </AuthCard>
  );
}
