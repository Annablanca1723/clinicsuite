"use client";
import Link from "next/link";
import { useReloadOnNewVersion } from "@/components/new-version";

/**
 * Error contenido en UNA sección (agenda, caja, pacientes…): el menú y las demás secciones siguen funcionando.
 * Sin detalle técnico en pantalla; queda en el registro del servidor con el código.
 */
export function SectionError({ section, error, reset }: { section: string; error: Error & { digest?: string }; reset: () => void }) {
  useReloadOnNewVersion(error);
  return (
    <div className="mx-auto max-w-md space-y-3 py-16 text-center" data-testid="error-page" data-section={section}>
      <h1 className="h1">{section}: algo no ha ido bien</h1>
      <p className="text-sm text-stone-600">
        No se ha podido mostrar esta pantalla de {section.toLowerCase()}. Las demás secciones del menú funcionan con normalidad y no se ha perdido nada de lo guardado.
      </p>
      {error.digest && <p className="text-xs text-stone-400">Código del error: {error.digest}</p>}
      <div className="flex justify-center gap-2">
        <button className="btn" onClick={() => reset()}>Reintentar</button>
        <Link href="/" className="btn-secondary">Volver a Hoy</Link>
      </div>
    </div>
  );
}
