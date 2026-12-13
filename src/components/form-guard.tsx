"use client";
// Evita envíos dobles (2ª ronda de pruebas N2: un doble clic creaba dos fichas o dos facturas).
// 1. Mientras un formulario se está enviando, un segundo envío del mismo formulario se ignora y sus
//    botones se ven desactivados.
// 2. Cada formulario lleva una clave de un solo uso («_once») que el servidor guarda: si el mismo
//    envío llega dos veces (red lenta, reintento, otra pestaña), la segunda vez no hace nada
//    (ver runOnce en src/lib/actions.ts).
// La clave se renueva cuando cambia la página o la URL (es decir, después de cada resultado).
import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";

const PENDING = "data-submitting";
const tokens = new WeakMap<HTMLFormElement, string>();
/** Si nada cambia en este tiempo (p. ej. una descarga), el formulario se vuelve a poder enviar. */
const RELEASE_MS = 10_000;

function release(form: HTMLFormElement) {
  form.removeAttribute(PENDING);
  form.removeAttribute("aria-busy");
  for (const b of form.querySelectorAll<HTMLButtonElement>("button[data-guard-disabled]")) {
    b.disabled = false;
    b.removeAttribute("data-guard-disabled");
  }
}

function newToken() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function FormGuard() {
  const pathname = usePathname();
  const search = useSearchParams().toString();

  useEffect(() => {
    const onSubmit = (e: SubmitEvent) => {
      const form = e.target as HTMLFormElement;
      if (!(form instanceof HTMLFormElement) || form.method.toLowerCase() === "get") return;
      if (form.hasAttribute(PENDING)) {
        // Ya se está enviando: se ignora (antes de que React lo procese).
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      form.setAttribute(PENDING, "1");
      form.setAttribute("aria-busy", "true");
      // Se desactivan después de que el navegador haya recogido el botón pulsado.
      setTimeout(() => {
        for (const b of form.querySelectorAll<HTMLButtonElement>("button:not([disabled])")) {
          b.disabled = true;
          b.setAttribute("data-guard-disabled", "1");
        }
      }, 0);
      setTimeout(() => release(form), RELEASE_MS);
    };
    // La clave viaja en el FormData que crea React al enviar, sin tocar el DOM del formulario.
    const onFormData = (e: FormDataEvent) => {
      const form = e.target as HTMLFormElement;
      if (!(form instanceof HTMLFormElement) || form.method.toLowerCase() === "get") return;
      let t = tokens.get(form);
      if (!t) tokens.set(form, (t = newToken()));
      if (!e.formData.has("_once")) e.formData.set("_once", t);
    };
    document.addEventListener("submit", onSubmit, true);
    document.addEventListener("formdata", onFormData, true);
    return () => {
      document.removeEventListener("submit", onSubmit, true);
      document.removeEventListener("formdata", onFormData, true);
    };
  }, []);

  // Llegó el resultado (cambió la página o la URL): todos los formularios se pueden volver a enviar,
  // con una clave nueva.
  useEffect(() => {
    for (const form of document.querySelectorAll<HTMLFormElement>("form")) {
      release(form);
      tokens.delete(form);
    }
  }, [pathname, search]);

  return null;
}
