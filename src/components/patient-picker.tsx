"use client";
// Buscador de fichas para formularios (ronda de 117 pruebas, 109: el desplegable solo tenía las 100 primeras
// de 20 000). Se escribe parte del nombre, apellidos, teléfono o email y se elige de la lista. Al formulario
// solo llega el id (campo oculto). Si se escribe algo y no se elige, el formulario no se envía.
import { useEffect, useId, useRef, useState } from "react";

type Row = { id: string; name: string; birth: string | null };

export function PatientPicker({ name = "patientId", label, placeholder = "Escribe nombre, apellidos o teléfono…", initial }: {
  name?: string;
  label: string;
  placeholder?: string;
  initial?: { id: string; name: string };
}) {
  const [text, setText] = useState(initial?.name ?? "");
  const [chosen, setChosen] = useState<Row | null>(initial ? { ...initial, birth: null } : null);
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const listId = useId();

  // La validación del navegador: texto escrito sin elegir ficha = no se envía.
  useEffect(() => {
    input.current?.setCustomValidity(text.trim() && !chosen ? "Elige una ficha de la lista" : "");
  }, [text, chosen]);

  useEffect(() => {
    if (chosen || text.trim().length < 2) { setRows([]); setTotal(0); setState("idle"); return; }
    const my = ++seq.current;
    setState("loading");
    const t = setTimeout(async () => {
      try {
        const res = await fetch("/pacientes/buscar", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q: text }),
          cache: "no-store",
        });
        if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) throw new Error(String(res.status));
        const data = (await res.json()) as { rows: Row[]; total: number };
        if (my !== seq.current) return; // llegó tarde: ya se escribió otra cosa
        setRows(data.rows); setTotal(data.total); setActive(0); setState("idle"); setOpen(true);
      } catch {
        if (my === seq.current) setState("error");
      }
    }, 250);
    return () => clearTimeout(t);
  }, [text, chosen]);

  const pick = (r: Row) => {
    setChosen(r);
    setText(r.name + (r.birth ? ` · ${r.birth}` : ""));
    setOpen(false);
  };

  return (
    <div className="relative">
      <label className="label" htmlFor={`${listId}-input`}>{label}</label>
      <input type="hidden" name={name} value={chosen?.id ?? ""} />
      <input
        id={`${listId}-input`}
        ref={input}
        className="input"
        value={text}
        required
        autoComplete="off"
        placeholder={placeholder}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && rows[active] ? `${listId}-${active}` : undefined}
        data-testid="patient-picker"
        onChange={(e) => { setText(e.target.value); setChosen(null); }}
        onFocus={() => rows.length > 0 && !chosen && setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (!open || rows.length === 0) return;
          if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, rows.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
          else if (e.key === "Enter") { e.preventDefault(); pick(rows[active]); }
          else if (e.key === "Escape") setOpen(false);
        }}
      />
      {state === "loading" && <p className="mt-1 text-xs text-stone-500">Buscando…</p>}
      {state === "error" && <p className="mt-1 text-xs text-red-700" role="alert">No se ha podido buscar. Inténtalo de nuevo.</p>}
      {text.trim().length > 0 && text.trim().length < 2 && !chosen && <p className="mt-1 text-xs text-stone-500">Escribe al menos 2 letras.</p>}
      {open && !chosen && state !== "error" && text.trim().length >= 2 && (
        <ul id={listId} role="listbox" className="absolute z-20 mt-1 max-h-72 w-full overflow-auto rounded-md border border-stone-200 bg-white shadow-lg">
          {rows.map((r, i) => (
            <li key={r.id} id={`${listId}-${i}`} role="option" aria-selected={i === active}>
              <button
                type="button"
                className={`block w-full px-3 py-2 text-left text-sm ${i === active ? "bg-brand-50" : "hover:bg-stone-50"}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(r)}
              >
                {r.name}{r.birth && <span className="text-stone-500"> · {r.birth}</span>}
              </button>
            </li>
          ))}
          {rows.length === 0 && <li className="px-3 py-2 text-sm text-stone-500">Ninguna ficha coincide.</li>}
          {total > rows.length && (
            <li className="border-t border-stone-100 px-3 py-2 text-xs text-stone-600" data-testid="picker-more">
              Hay {total} fichas que coinciden; se ven las {rows.length} primeras. Escribe más (p. ej. nombre y apellido) para afinar.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
