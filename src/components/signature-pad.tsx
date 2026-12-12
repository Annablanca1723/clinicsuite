"use client";
import { useEffect, useRef } from "react";

/** Firma con el dedo o el lápiz en la tablet. Guarda el trazo como imagen en un campo oculto. */
export function SignaturePad({ name }: { name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const c = canvas.current!;
    const ctx = c.getContext("2d")!;
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    let drawing = false;
    let points = 0; // un toque suelto no es una firma: hace falta un trazo mínimo
    const pos = (e: PointerEvent) => {
      const r = c.getBoundingClientRect();
      return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height] as const;
    };
    const down = (e: PointerEvent) => { drawing = true; ctx.beginPath(); ctx.moveTo(...pos(e)); c.setPointerCapture(e.pointerId); };
    const move = (e: PointerEvent) => { if (!drawing) return; points++; ctx.lineTo(...pos(e)); ctx.stroke(); };
    const up = () => { if (!drawing) return; drawing = false; input.current!.value = points >= 8 ? c.toDataURL("image/png") : ""; };
    c.addEventListener("signature:clear", () => { points = 0; });
    c.addEventListener("pointerdown", down);
    c.addEventListener("pointermove", move);
    c.addEventListener("pointerup", up);
    return () => { c.removeEventListener("pointerdown", down); c.removeEventListener("pointermove", move); c.removeEventListener("pointerup", up); };
  }, []);

  const clear = () => {
    const c = canvas.current!;
    c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
    c.dispatchEvent(new Event("signature:clear"));
    input.current!.value = "";
  };

  return (
    <div>
      <canvas ref={canvas} width={500} height={150} className="w-full touch-none rounded-lg border border-dashed border-stone-400 bg-white" />
      <input ref={input} type="hidden" name={name} />
      <button type="button" onClick={clear} className="mt-1 text-xs text-stone-500 underline">Borrar firma</button>
    </div>
  );
}
