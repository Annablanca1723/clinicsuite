// Bus de eventos entre módulos.
//
// Un módulo no llama a otro para "avisar" de algo: publica un evento con un contrato fijo
// (abajo) y quien lo necesite se suscribe. Así, añadir un módulo nuevo (p. ej. nóminas
// escuchando "appointment.completed") no obliga a tocar el módulo que publica.
//
// Los suscriptores se ejecutan DENTRO de la misma transacción de base de datos que el
// publicador: si cualquiera falla, no se guarda nada (todo o nada). Para efectos externos
// (WhatsApp, email, TARDOC) se usará una bandeja de salida (outbox) con reintentos.
import type { Prisma } from "@prisma/client";
import type { Ctx } from "./context";

type Tx = Prisma.TransactionClient;

/** Contratos de los eventos. Cambiar uno es un cambio de contrato: hay pruebas que lo vigilan. */
export interface DomainEvents {
  "appointment.completed": {
    appointmentId: string;
    patientId: string;
    practitionerId: string;
    /** Inicio de la cita: da la fecha de la prestación de la factura. */
    startsAt: Date;
    service: {
      name: string;
      priceRappen: number;
      vatRateBp: number;
      /**
       * FIXED: vale vatRateBp. AESTHETIC: el IVA depende de si lo hace el médico en persona. CURATIVE: sin IVA
       * si lo hace un profesional sanitario (src/lib/vat.ts).
       */
      vatRule: "FIXED" | "AESTHETIC" | "CURATIVE";
      billingType: "PRIVATE" | "TARDOC";
      tardocCode: string | null;
    };
  };
  "injection.recorded": {
    injectionId: string;
    patientId: string;
    lotId: string;
    quantity: string; // decimal en texto, sin pérdida de precisión
  };
}

export type EventName = keyof DomainEvents;
type Handler<K extends EventName> = (tx: Tx, ctx: Ctx, payload: DomainEvents[K]) => Promise<void>;

/** Eventos que DEBEN tener al menos un suscriptor; si no, es un error de montaje y se avisa. */
const REQUIRED: EventName[] = ["appointment.completed"];

const handlers = new Map<EventName, { module: string; fn: Handler<EventName> }[]>();

export function subscribe<K extends EventName>(event: K, module: string, fn: Handler<K>) {
  const list = handlers.get(event) ?? [];
  if (list.some((h) => h.module === module)) return; // idempotente (recargas en desarrollo)
  list.push({ module, fn: fn as unknown as Handler<EventName> });
  handlers.set(event, list);
}

export async function publish<K extends EventName>(tx: Tx, ctx: Ctx, event: K, payload: DomainEvents[K]) {
  const list = handlers.get(event) ?? [];
  if (list.length === 0 && REQUIRED.includes(event)) {
    throw new Error(`Nadie escucha «${event}»: falta importar src/modules/wiring.ts`);
  }
  for (const h of list) await h.fn(tx, ctx, payload);
}

export function subscribers(event: EventName) {
  return (handlers.get(event) ?? []).map((h) => h.module);
}
