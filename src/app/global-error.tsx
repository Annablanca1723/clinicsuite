"use client";
import { useReloadOnNewVersion } from "@/components/new-version";

// Último recurso si falla el propio marco de la aplicación: también en español.
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useReloadOnNewVersion(error);
  return (
    <html lang="es">
      <body style={{ fontFamily: "system-ui, sans-serif", textAlign: "center", padding: "6rem 1rem" }}>
        <h1 style={{ fontSize: "1.25rem", fontWeight: 600 }}>Algo no ha ido bien</h1>
        <p style={{ color: "#57534e", fontSize: "0.9rem" }}>No se ha podido cargar el programa. No se ha perdido nada de lo que ya estaba guardado.</p>
        {error.digest && <p style={{ color: "#a8a29e", fontSize: "0.75rem" }}>Código del error: {error.digest}</p>}
        <button onClick={() => reset()} style={{ marginTop: "1rem", padding: "0.5rem 1rem" }}>Reintentar</button>
      </body>
    </html>
  );
}
