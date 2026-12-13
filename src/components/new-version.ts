"use client";
import { useEffect } from "react";

// Durante un despliegue conviven dos versiones. Si una página de la versión anterior envía un formulario
// al servidor nuevo (o al revés), Next.js no encuentra la acción: en vez de mostrar un error, se recarga
// la página una vez para traer la versión actual. Nada se había guardado (la acción no llegó a ejecutarse).
const KEY = "clinicsuite:recarga-version";

export function isVersionMismatch(error: Error): boolean {
  return /Server Action/i.test(error.message) && /(deployment|not found|Failed to find)/i.test(error.message);
}

export function useReloadOnNewVersion(error: Error) {
  useEffect(() => {
    if (!isVersionMismatch(error)) return;
    const last = Number(sessionStorage.getItem(KEY) ?? 0);
    if (Date.now() - last < 30_000) return; // una sola vez: si vuelve a pasar, se muestra el error
    sessionStorage.setItem(KEY, String(Date.now()));
    window.location.reload();
  }, [error]);
}
