// Versión legible de la exportación (nLPD art. 25: la información se da «de forma comprensible»; ronda de
// pruebas de usuaria, escenario 31). datos.json sigue en el ZIP para llevarse los datos a otro programa
// (art. 28); este HTML es lo que la paciente abre con doble clic en cualquier ordenador o móvil.
//
// Se recorre el MISMO objeto que va a datos.json, sin elegir campos: así nada de lo exportado se queda fuera de
// la versión legible. Todo el texto se escapa (las notas las escribe la clínica, pero no se interpreta HTML).

const LABELS: Record<string, string> = {
  exportedAt: "Fecha de la exportación", patient: "Datos personales", anamneses: "Anamnesis", appointments: "Citas", invoices: "Facturas",
  photoFiles: "Ficheros de fotos (carpeta «fotos» del ZIP)", notes: "Notas", injections: "Inyectables", consents: "Consentimientos", photos: "Fotos (registro)",
  firstName: "Nombre", lastName: "Apellidos", birthDate: "Fecha de nacimiento", sex: "Sexo", phone: "Móvil", email: "Email",
  street: "Calle", houseNumber: "Número", postalCode: "Código postal", town: "Población", country: "País", address: "Dirección",
  basicInsurance: "Seguro básico", insurer: "Caja de seguro", insuranceNumber: "Nº de asegurado", ahvNumber: "Nº AVS",
  alerts: "Alertas médicas", marketingConsent: "Acepta comunicaciones", createdAt: "Creado", updatedAt: "Modificado",
  version: "Versión", data: "Respuestas", startsAt: "Fecha y hora", endsAt: "Fin", service: "Tratamiento", status: "Estado",
  number: "Número", issuedAt: "Emitida", dueAt: "Vence", serviceDate: "Fecha del tratamiento", lines: "Líneas", payments: "Cobros",
  description: "Concepto", quantity: "Cantidad", unitPriceRappen: "Precio", vatRateBp: "IVA", lineTotalRappen: "Importe",
  discountBp: "Descuento", subtotalRappen: "Subtotal", vatRappen: "IVA", totalRappen: "Total", amountRappen: "Importe",
  method: "Forma de pago", receivedAt: "Cobrado", kind: "Tipo", takenAt: "Fecha", zone: "Zona", retractedAt: "Retirada",
  retractReason: "Motivo de la retirada", destroyedAt: "Destruida",
  file: "Fichero", body: "Texto", title: "Título", signedAt: "Firmado", signedByName: "Firmado por", revokedAt: "Revocado",
  textSnapshot: "Texto firmado", author: "Escrita por", date: "Fecha", recordedAt: "Anotado", product: "Producto", lot: "Lote",
  voided: "Anulado", at: "Fecha", reasons: "Motivos", detail: "Explicación", late: "Corregido tarde", correctionOf: "Corrige un registro anterior",
  expiredAtAdministration: "Lote caducado al administrarlo",
  administeredAt: "Administrado", lotNumber: "Lote", expiresAt: "Caduca", unit: "Unidad",
  alergias: "Alergias", medicacion: "Medicación actual", anticoagulantes: "Anticoagulantes o aspirina", embarazo: "Embarazo o lactancia",
  autoinmunes: "Enfermedades autoinmunes o neuromusculares", herpes: "Herpes labial recurrente", previos: "Tratamientos estéticos previos",
  observaciones: "Observaciones", creditNotes: "Abonos", reason: "Motivo", refundRappen: "Devuelto", refundMethod: "Forma de devolución",
  billingType: "Tipo de factura", cancelReason: "Motivo de la anulación", externalRef: "Referencia externa", billedInsurer: "Caja de seguro facturada",
  billedInsuranceNumber: "Nº de asegurado facturado", billedAhvNumber: "Nº AVS facturado", paymentReference: "Referencia de pago",
  creditorSnapshot: "Emisor de la factura", debtorSnapshot: "Destinataria de la factura", iban: "IBAN", name: "Nombre", language: "Idioma",
  provider: "Profesional", gln: "GLN", vatNumber: "Nº de IVA", tardocCode: "Código TARDOC", curative: "Asistencia sanitaria curativa",
  canton: "Cantón",
};
const VALUES: Record<string, string> = {
  PRIVATE: "Privada", TARDOC: "Seguro básico (TARDOC)", DRAFT: "Borrador", ISSUED: "Emitida, pendiente de pago", PAID: "Pagada",
  CANCELLED: "Anulada", CREDITED: "Abonada", SERVICE: "Tratamiento", PRODUCT: "Producto", CASH: "Efectivo", CARD: "Tarjeta",
  TWINT: "TWINT", TRANSFER: "Transferencia", BOOKED: "Reservada", CONFIRMED: "Confirmada", ARRIVED: "Llegó", COMPLETED: "Hecha",
  NO_SHOW: "No vino", CLINICAL: "Nota clínica", TREATMENT: "Nota de tratamiento (esteticista)", BEFORE: "Antes", AFTER: "Después",
  WRONG_PATIENT: "Era de otra paciente", de: "Alemán", fr: "Francés", it: "Italiano", en: "Inglés",
};
// Solo se traducen valores de estos campos (un texto libre que diga «de» o «PAID» se queda como está).
const ENUM_KEYS = new Set(["status", "billingType", "kind", "method", "refundMethod", "language", "retractReason", "reasons"]);
// Lo técnico no le dice nada a la paciente (identificadores internos, huellas, firmas en imagen, contadores).
const HIDDEN = /^(id|.*Id|.*Ids|sha256|shownSha256|signature|signaturePng|hasAlerts|version_|_.*)$/;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// Object.hasOwn: una clave como «constructor» no debe sacar nada del prototipo (revisión PR 36, O1).
const label = (k: string) => (Object.hasOwn(LABELS, k) ? LABELS[k] : k);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?Z)?$/;
const zurich = new Intl.DateTimeFormat("es-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
const dayOnly = new Intl.DateTimeFormat("es-CH", { timeZone: "UTC", day: "2-digit", month: "2-digit", year: "numeric" });
// Fechas que son un día, no un momento (se guardan a las 00:00 UTC).
const DAY_KEYS = new Set(["birthDate", "serviceDate", "dueAt", "expiresAt"]);

function scalar(key: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "Sí" : "No";
  if (typeof v === "number" || (typeof v === "string" && /^-?\d+$/.test(v))) {
    const n = Number(v);
    if (/Rappen$/.test(key)) return esc(`CHF ${(n / 100).toFixed(2)}`);
    if (/Bp$/.test(key)) return esc(`${(n / 100).toLocaleString("es-CH")} %`);
    return esc(String(v));
  }
  if (typeof v === "string" && (ISO.test(v) || DATE_ONLY.test(v))) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return esc(DAY_KEYS.has(key) || DATE_ONLY.test(v) ? dayOnly.format(d) : zurich.format(d));
  }
  if (typeof v === "string" && ENUM_KEYS.has(key) && Object.hasOwn(VALUES, v)) return esc(VALUES[v]);
  return esc(String(v)).replace(/\n/g, "<br>");
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const visible = (o: Record<string, unknown>) => Object.entries(o).filter(([k]) => !HIDDEN.test(k));

function render(key: string, v: unknown): string {
  if (Array.isArray(v)) {
    if (!v.length) return "<p class=v>Ninguno.</p>";
    if (v.every((x) => !isPlain(x) && !Array.isArray(x))) return `<p class=v>${v.map((x) => scalar(key, x)).join(", ")}</p>`;
    return v.map((item, i) => `<div class=item><div class=n>${esc(label(key))} · ${i + 1}</div>${render(key, item)}</div>`).join("");
  }
  if (isPlain(v)) {
    const rows = visible(v).map(([k, x]) => `<tr><th>${esc(label(k))}</th><td>${Array.isArray(x) || isPlain(x) ? render(k, x) : scalar(k, x)}</td></tr>`);
    return `<table>${rows.join("")}</table>`;
  }
  return `<p class=v>${scalar(key, v)}</p>`;
}

/** Claves visibles sin traducir (la prueba exige que no haya ninguna con una exportación completa). */
export function untranslatedKeys(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => untranslatedKeys(x, out));
  else if (isPlain(v)) for (const [k, x] of visible(v)) { if (!Object.hasOwn(LABELS, k)) out.add(k); untranslatedKeys(x, out); }
  return out;
}

// En el salón (SalonSuite) no hay datos de salud: esos campos van siempre vacíos y solo confunden (ronda 3, 247).
const MEDICAL_KEYS = new Set(["basicInsurance", "insurer", "insuranceNumber", "ahvNumber", "alerts", "billedInsurer", "billedInsuranceNumber", "billedAhvNumber", "tardocCode", "curative", "billingType"]);
const withoutMedical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(withoutMedical) : isPlain(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !MEDICAL_KEYS.has(k)).map(([k, x]) => [k, withoutMedical(x)])) : v;

export function readableExportHtml(data: Record<string, unknown>, clinicName?: string, edition: "MEDICAL" | "BEAUTY" = "MEDICAL"): string {
  data = { ...data };
  if (isPlain(data.patient)) {
    // «Versión» de la ficha es un contador interno (bloqueo optimista), no un dato de la paciente.
    const patient = Object.fromEntries(Object.entries(data.patient).filter(([k]) => k !== "version"));
    data.patient = patient;
  }
  if (edition === "BEAUTY") data = withoutMedical(data) as Record<string, unknown>;
  if (edition === "BEAUTY" && (data.photoFiles === null || data.photoFiles === undefined)) delete data.photoFiles;
  const hasPhotos = Array.isArray(data.photoFiles) && data.photoFiles.length > 0;
  const p = isPlain(data.patient) ? data.patient : {};
  const who = [p.firstName, p.lastName].filter((x) => typeof x === "string").join(" ");
  const sections = visible(data).filter(([k]) => k !== "exportedAt").map(([k, v]) => `<section><h2>${esc(label(k))}</h2>${render(k, v)}</section>`);
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Datos de ${esc(who)}</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:56rem;margin:2rem auto;padding:0 1rem;color:#1c1917;line-height:1.4}
h1{font-size:1.5rem}h2{font-size:1.15rem;border-bottom:1px solid #d6d3d1;padding-bottom:.25rem;margin-top:2rem}
table{border-collapse:collapse;width:100%;margin:.25rem 0}th{text-align:left;vertical-align:top;width:14rem;color:#57534e;font-weight:500;padding:.2rem .5rem .2rem 0}
td{padding:.2rem 0;overflow-wrap:anywhere}.item{border-left:3px solid #e7e5e4;padding-left:.75rem;margin:.75rem 0}.n{font-size:.8rem;color:#78716c}
.v{margin:.25rem 0}.nota{font-size:.85rem;color:#57534e}@media print{body{margin:0}}
</style></head><body>
<h1>Datos de ${esc(who)}</h1>
<p class=nota>Copia de todos los datos que ${clinicName ? esc(clinicName) : "la clínica"} guarda sobre usted (derecho de acceso, art. 25 nLPD),
preparada el ${scalar("exportedAt", data.exportedAt)}.${hasPhotos ? " Las fotos están en la carpeta «fotos» de este mismo fichero ZIP." : ""}
El fichero «datos.json» contiene lo mismo en un formato para llevarlo a otro programa.</p>
${sections.join("\n")}
</body></html>
`;
}
