export function Flash({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const error = typeof sp.error === "string" ? sp.error : null;
  const denied = sp.denegado;
  // «t» cambia en cada acción: así cada resultado es un aviso nuevo (y las pruebas lo distinguen).
  const t = typeof sp.t === "string" ? sp.t : "";
  if (error) return <div key={`e${t}`} data-testid="flash-error" data-ts={t} className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">{error}</div>;
  if (denied) return <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800">No tienes permiso para esa sección.</div>;
  if (sp.ok) return <div key={`o${t}`} data-testid="flash-ok" data-ts={t} className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800">Guardado.</div>;
  return null;
}
