import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { redirect } from "next/navigation";
import { clearPendingRecoveryCodes, pendingRecoveryCodes } from "@/lib/auth";
import { PrintButton } from "@/components/print-button";

async function saved() {
  "use server";
  const { sessionId } = await requireCtx(undefined, { allowPasswordChangePending: true });
  await clearPendingRecoveryCodes(sessionId);
  redirect("/cuenta");
}

// Muestra los códigos de recuperación hasta que se confirman como guardados (máx. 10 min); después no se ven más.
export default async function RecoveryCodes() {
  const { sessionId } = await requireCtx(undefined, { allowPasswordChangePending: true });
  const codes = await pendingRecoveryCodes(sessionId);
  if (!codes) {
    return (
      <div className="max-w-md space-y-4">
        <h1 className="h1">Códigos de recuperación</h1>
        <p className="text-sm text-stone-600">Los códigos solo se muestran una vez. Si no los guardaste, genera unos nuevos desde <Link className="underline" href="/cuenta">Mi cuenta</Link>.</p>
      </div>
    );
  }
  return (
    <div className="max-w-md space-y-4">
      <h1 className="h1">Guarda tus códigos de recuperación</h1>
      <p className="text-sm text-stone-600">Si pierdes el móvil, cada código te deja entrar <b>una vez</b>. Imprímelos o guárdalos en un lugar seguro, fuera de la clínica. No se volverán a mostrar.</p>
      <ol data-testid="recovery-codes" className="card grid grid-cols-2 gap-2 font-mono text-lg">
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ol>
      <div className="no-print flex gap-2">
        <PrintButton />
        <form action={saved}><button className="btn">Los he guardado, continuar</button></form>
      </div>
    </div>
  );
}
