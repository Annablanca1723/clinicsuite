// Versión legible de la exportación (nLPD art. 25: la información se da «de forma comprensible»; ronda de
// pruebas de usuaria, escenario 31). datos.json sigue en el ZIP para llevarse los datos a otro programa
// (art. 28); este HTML es lo que la paciente abre con doble clic en cualquier ordenador o móvil.
//
// Se recorre el MISMO objeto que va a datos.json, sin elegir campos: así nada de lo exportado se queda fuera de
// la versión legible. Todo el texto se escapa (las notas las escribe la clínica, pero no se interpreta HTML).

const LABELS: Record<string, string> = {
  exportedAt: "Fecha de la exportación", patient: "Datos personales", anamneses: "Anamnesis", appointments: "Citas", invoices: "Facturas",
  photoFiles: "Fotos", notes: "Notas clínicas", injections: "Inyectables", consents: "Consentimientos", photos: "Fotos",
  firstName: "Nombre", lastName: "Apellidos", birthDate: "Fecha de nacimiento", sex: "Sexo", phone: "Móvil", email: "Email",
  street: "Calle", houseNumber: "Número", postalCode: "Código postal", town: "Población", country: "País",
  basicInsurance: "Seguro básico", insurer: "Caja de seguro", insuranceNumber: "Nº de asegurado", ahvNumber: "Nº AVS",
  alerts: "Alertas médicas", marketingConsent: "Acepta comunicaciones", createdAt: "Creado", updatedAt: "Modificado",
  version: "Versión", data: "Respuestas", startsAt: "Fecha y hora", endsAt: "Fin", service: "Tratamiento", status: "Estado",
  number: "Número", issuedAt: "Emitida", dueAt: "Vence", serviceDate: "Fecha del tratamiento", lines: "Líneas", payments: "Cobros",
  description: "Concepto", quantity: "Cantidad", unitPriceRappen: "Precio", vatRateBp: "IVA", lineTotalRappen: "Importe",
  discountBp: "Descuento", subtotalRappen: "Subtotal", vatRappen: "IVA", totalRappen: "Total", amountRappen: "Importe",
  method: "Forma de pago", receivedAt: "Cobrado", kind: "Tipo", takenAt: "Fecha", zone: "Zona", retractedAt: "Retirada",
  file: "Fichero", body: "Texto", title: "Título", signedAt: "Firmado", signedByName: "Firmado por", revokedAt: "Revocado",
  administeredAt: "Administrado", product: "Producto", lot: "Lote", lotNumber: "Lote", expiresAt: "Caduca", unit: "Unidad",
  alergias: "Alergias", medicacion: "Medicación actual", anticoagulantes: "Anticoagulantes o aspirina", embarazo: "Embarazo o lactancia",
  autoinmunes: "Enfermedades autoinmunes o neuromusculares", herpes: "Herpes labial recurrente", previos: "Tratamientos estéticos previos",
  observaciones: "Observaciones", creditNotes: "Abonos", reason: "Motivo",
};
// Lo técnico no le dice nada a la paciente (identificadores internos, huellas, firmas en imagen).
const HIDDEN = /^(id|.*Id|.*Ids|sha256|shownSha256|signature|signaturePng|clinicId|hasAlerts|_.*)$/;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const label = (k: string) => LABELS[k] ?? k;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const zurich = new Intl.DateTimeFormat("es-CH", { timeZone: "Europe/Zurich", dateStyle: "short", timeStyle: "short" });

function scalar(key: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "Sí" : "No";
  if (v instanceof Date) return esc(zurich.format(v));
  if (typeof v === "number" || typeof v === "bigint" || (typeof v === "string" && /^-?\d+$/.test(v))) {
    const n = Number(v);
    if (/Rappen$/.test(key)) return esc(`CHF ${(n / 100).toFixed(2)}`);
    if (/Bp$/.test(key)) return esc(`${(n / 100).toLocaleString("es-CH")} %`);
    return esc(String(v));
  }
  if (typeof v === "string" && ISO.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return esc(zurich.format(d));
  }
  return esc(String(v)).replace(/\n/g, "<br>");
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !(v instanceof Date) && !Array.isArray(v);
const visible = (o: Record<string, unknown>) => Object.entries(o).filter(([k]) => !HIDDEN.test(k));

function render(key: string, v: unknown, depth: number): string {
  if (Array.isArray(v)) {
    if (!v.length) return "<p class=v>Ninguno.</p>";
    return v.map((item, i) => `<div class=item><div class=n>${esc(label(key))} ${i + 1}</div>${render(key, item, depth + 1)}</div>`).join("");
  }
  if (isPlain(v)) {
    const rows = visible(v).map(([k, x]) =>
      Array.isArray(x) || isPlain(x)
        ? `<tr><th>${esc(label(k))}</th><td>${render(k, x, depth + 1)}</td></tr>`
        : `<tr><th>${esc(label(k))}</th><td>${scalar(k, x)}</td></tr>`);
    return `<table>${rows.join("")}</table>`;
  }
  return `<p class=v>${scalar(key, v)}</p>`;
}

export function readableExportHtml(data: Record<string, unknown>, clinicName?: string): string {
  const p = isPlain(data.patient) ? data.patient : {};
  const who = [p.firstName, p.lastName].filter((x) => typeof x === "string").join(" ");
  const sections = visible(data).filter(([k]) => k !== "exportedAt").map(([k, v]) => `<section><h2>${esc(label(k))}</h2>${render(k, v, 0)}</section>`);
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
preparada el ${scalar("exportedAt", data.exportedAt)}. Las fotos están en la carpeta «fotos» de este mismo fichero ZIP.
El fichero «datos.json» contiene lo mismo en un formato para llevarlo a otro programa.</p>
${sections.join("\n")}
</body></html>
`;
}
