"use client";
import { useReloadOnNewVersion } from "@/components/new-version";
import Link from "next/link";

// Fallo inesperado en una pantalla: mensaje en español (2ª ronda N3). No se muestra el detalle técnico;
// queda en el registro del servidor con este código.
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useReloadOnNewVersion(error);
  return (
    <div className="mx-auto max-w-md space-y-3 py-16 text-center" data-testid="error-page">
      <h1 className="h1">Algo no ha ido bien</h1>
      <p className="text-sm text-stone-600">No se ha podido mostrar esta pantalla. No se ha perdido nada de lo que ya estaba guardado.</p>
      {error.digest && <p className="text-xs text-stone-400">Código del error: {error.digest}</p>}
      <div className="flex justify-center gap-2">
        <button className="btn" onClick={() => reset()}>Reintentar</button>
        <Link href="/" className="btn-secondary">Volver al inicio</Link>
      </div>
    </div>
  );
}
