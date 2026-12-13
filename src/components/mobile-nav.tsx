"use client";
// Menú lateral que en móvil y tablet se pliega (2ª ronda de pruebas S1/F8): arriba queda una barra con
// el nombre y el botón «Menú»; el menú se abre por encima y se cierra al elegir una sección.
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";

export function MobileNav({ brand, clinic, children }: { brand: string; clinic: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <header className="no-print sticky top-0 z-30 flex items-center justify-between border-b border-stone-200 bg-white px-4 py-3 lg:hidden">
        <div className="min-w-0">
          <div className="font-semibold text-brand-900">{brand}</div>
          <div className="truncate text-xs text-stone-500">{clinic}</div>
        </div>
        <button type="button" className="btn-secondary" aria-expanded={open} aria-controls="app-menu" onClick={() => setOpen((o) => !o)} data-testid="menu-button">
          {open ? "Cerrar" : "Menú"}
        </button>
      </header>
      {open && <div className="no-print fixed inset-0 z-30 bg-black/30 lg:hidden" onClick={() => setOpen(false)} aria-hidden="true" />}
      <aside
        id="app-menu"
        data-testid="app-menu"
        className={`no-print w-64 shrink-0 flex-col border-r border-stone-200 bg-white lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-56 ${
          open ? "fixed inset-y-0 left-0 z-40 flex overflow-y-auto shadow-xl" : "hidden"
        }`}
      >
        {children}
      </aside>
    </>
  );
}
