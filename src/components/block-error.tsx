import type { Loaded } from "@/lib/blocks";

type Failed = Extract<Loaded<unknown>, { ok: false }>;

/** Aviso en el sitio de una parte que no se ha podido cargar. El resto de la pantalla sigue funcionando. */
export function BlockError({ what, failures }: { what: string; failures: Failed[] }) {
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="block-error" data-section={failures.map((f) => f.section).join(",")}>
      <p><b>{what}</b> no se ha podido cargar ahora. El resto de la pantalla funciona y no se ha perdido nada de lo guardado.</p>
      <p className="mt-1 text-xs text-amber-800">Vuelve a cargar la página en un momento. Si se repite, avisa a soporte con la referencia {failures.map((f) => f.ref).join(", ")}.</p>
    </div>
  );
}

/** Para formularios que dependen de datos que no han llegado: se explica por qué no se ofrece. */
export function BlockedAction({ action, failures }: { action: string; failures: Failed[] }) {
  return (
    <div className="mt-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900" data-testid="blocked-action" data-section={failures.map((f) => f.section).join(",")}>
      <p><b>{action}</b> no está disponible ahora: no se han podido cargar {failures.map((f) => f.section).join(", ")}, y sin esos datos no es seguro hacerlo.</p>
      <p className="mt-1 text-xs">Vuelve a cargar la página en un momento. Referencia: {failures.map((f) => f.ref).join(", ")}.</p>
    </div>
  );
}
