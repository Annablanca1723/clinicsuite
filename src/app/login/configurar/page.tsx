import { redirect } from "next/navigation";
import QRCode from "qrcode";
import { confirmEnrollment, LoginError, startEnrollment } from "@/lib/auth";
import { clientIp, currentSession, sessionToken, setSessionCookie } from "@/lib/session";
import { str } from "@/lib/actions";
import { AuthCard } from "@/components/auth-card";

async function confirm(form: FormData) {
  "use server";
  try {
    await setSessionCookie(await confirmEnrollment((await sessionToken()) ?? "", str(form, "activation"), str(form, "code"), await clientIp()));
  } catch (e) {
    const msg = e instanceof LoginError ? e.message : "Error al activar el doble factor";
    redirect(msg.includes("Vuelve a iniciar") ? `/login?error=${encodeURIComponent(msg)}&t=${Date.now()}` : `/login/configurar?error=${encodeURIComponent(msg)}&t=${Date.now()}`);
  }
  redirect("/cuenta/recuperacion");
}

export default async function EnrollPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.mfaVerified) redirect("/");
  if (s.user.totpSecret) redirect("/login/codigo");
  const { error } = await searchParams;
  const token = await sessionToken();
  if (!token) redirect("/login");
  const { secret, uri } = await startEnrollment(token);
  const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
  return (
    <AuthCard title="Activa el doble factor" subtitle="Es obligatorio para proteger los datos de los pacientes. Necesitas el código de activación que te ha dado dirección en persona." error={error}>
      <ol className="list-decimal space-y-2 pl-5 text-sm text-stone-700">
        <li>Instala en tu móvil Google Authenticator o Microsoft Authenticator.</li>
        <li>En la app, pulsa «+» y escanea este código:</li>
      </ol>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={qr} alt="Código QR para la app de verificación" className="mx-auto h-48 w-48" />
      <details className="text-xs text-stone-500">
        <summary className="cursor-pointer">¿No puedes escanear? Escribe esta clave</summary>
        <code data-testid="totp-secret" className="mt-1 block break-all rounded bg-stone-100 p-2 font-mono text-stone-800">{secret}</code>
      </details>
      <form action={confirm} className="space-y-3">
        <label className="label" htmlFor="activation">3. Código de activación (te lo da dirección)</label>
        <input id="activation" name="activation" autoComplete="off" placeholder="XXXX-XXXX-XXXX" required className="input text-center font-mono tracking-widest" />
        <label className="label" htmlFor="code">4. Código de 6 dígitos que muestra la app</label>
        <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required className="input text-center text-2xl tracking-[0.4em]" />
        <button className="btn w-full">Activar y entrar</button>
      </form>
    </AuthCard>
  );
}
