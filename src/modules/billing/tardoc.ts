// Conector de facturación TARDOC.
// Decisión del piloto: NO construimos TARDOC desde cero. Enviamos las facturas a un
// servicio existente (p. ej. Ärztekasse o MediData) que valida tarifas y las manda a la caja.
// Hasta tener contrato y acceso a su API, el conector "manual" deja la factura lista para
// exportar (XML/JSON) y subirla a mano en el portal del servicio.
import type { Invoice, InvoiceLine, Patient, User } from "@prisma/client";

/**
 * Lo que recibe el conector. OJO: en `patient`, insuranceNumber y ahvNumber llegan CIFRADOS (copia de la
 * factura): el conector real (Ärztekasse/MediData, XML) tiene que descifrarlos con decrypt() al generar el envío.
 */
export interface TardocSubmission {
  invoice: Invoice & { lines: InvoiceLine[] };
  patient: Patient;
  provider: Pick<User, "name" | "gln">;
}

export interface TardocConnector {
  readonly name: string;
  submit(s: TardocSubmission): Promise<{ externalRef: string; status: "SUBMITTED" | "PENDING_MANUAL" }>;
}

/** Comprobaciones mínimas antes de emitir; el servicio externo hace la validación tarifaria completa. */
export function validateTardoc(s: TardocSubmission): string[] {
  const errors: string[] = [];
  for (const l of s.invoice.lines) {
    if (!l.tardocCode) errors.push(`La línea «${l.description}» no tiene código TARDOC`);
    if (l.vatRateBp !== 0) errors.push(`La línea «${l.description}» lleva IVA; los actos TARDOC van exentos`);
  }
  if (!s.patient.basicInsurance) errors.push("La ficha no está marcada como «factura al seguro básico»");
  if (!s.patient.insurer) errors.push("El paciente no tiene caja de seguro");
  if (!s.patient.ahvNumber) errors.push("El paciente no tiene nº AVS");
  if (!s.provider.gln) errors.push("El profesional no tiene GLN");
  return errors;
}

export class ManualTardocConnector implements TardocConnector {
  readonly name = "manual";
  async submit(s: TardocSubmission) {
    const errors = validateTardoc(s);
    if (errors.length) throw new Error(errors.join("; "));
    return { externalRef: `MANUAL-${s.invoice.number}`, status: "PENDING_MANUAL" as const };
  }
}

export function tardocConnector(): TardocConnector {
  // Aquí se elegirá el conector real según la configuración de la clínica.
  return new ManualTardocConnector();
}
