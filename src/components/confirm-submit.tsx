"use client";
// Botón que pide confirmar antes de enviar (ronda de 117 pruebas, 59 y 60: «No vino» y «Anular» actuaban con un
// solo toque). Sin ventanas del navegador: el propio botón se convierte en «¿Seguro? Sí · No».
import { useState } from "react";

export function ConfirmSubmit({ label, question, className }: { label: string; question: string; className?: string }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return <button type="button" className={className} onClick={() => setAsking(true)}>{label}</button>;
  }
  return (
    <span className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs" role="group" aria-label={question}>
      <span>{question}</span>
      <button type="submit" className="rounded bg-red-700 px-2 py-0.5 font-medium text-white" autoFocus>Sí, {label.toLowerCase()}</button>
      <button type="button" className="rounded border border-stone-300 bg-white px-2 py-0.5" onClick={() => setAsking(false)}>No</button>
    </span>
  );
}
