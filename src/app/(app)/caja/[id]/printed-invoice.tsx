// Factura impresa (A4) con la QR-factura suiza abajo. El documento es para la paciente: va en el idioma
// del cantón de la clínica (la parte de pago solo admite alemán, francés, italiano o inglés).
import QRCode from "qrcode";
import { formatReference, qrPayload, type QrAddress } from "@/modules/billing";
import { formatIban } from "@/lib/swiss";

type Lang = "de" | "fr" | "it" | "en";

const T: Record<Lang, Record<string, string>> = {
  de: {
    invoice: "Rechnung", date: "Datum", due: "Zahlbar bis", vat: "MWST-Nr.", provider: "Leistungserbringer", item: "Leistung", qty: "Menge",
    price: "Preis", vatRate: "MWST", amount: "Betrag", subtotal: "Zwischentotal", total: "Total CHF", exempt: "von der Steuer ausgenommen", cancelled: "STORNIERT", discount: "Rabatt", rounded: "(gerundet auf 5 Rp.)",
    receipt: "Empfangsschein", payment: "Zahlteil", account: "Konto / Zahlbar an", reference: "Referenz", info: "Zusätzliche Informationen",
    payableBy: "Zahlbar durch", payableByBlank: "Zahlbar durch (Name/Adresse)", currency: "Währung", sum: "Betrag", acceptance: "Annahmestelle",
    cut: "Vor der Einzahlung abzutrennen", treatment: "Leistungsdatum",
  },
  fr: {
    invoice: "Facture", date: "Date", due: "Payable jusqu'au", vat: "N° TVA", provider: "Fournisseur de prestations", item: "Prestation", qty: "Quantité",
    price: "Prix", vatRate: "TVA", amount: "Montant", subtotal: "Sous-total", total: "Total CHF", exempt: "exclu du champ de l'impôt", cancelled: "ANNULÉE", discount: "Rabais", rounded: "(arrondi à 5 ct.)",
    receipt: "Récépissé", payment: "Section paiement", account: "Compte / Payable à", reference: "Référence", info: "Informations supplémentaires",
    payableBy: "Payable par", payableByBlank: "Payable par (nom/adresse)", currency: "Monnaie", sum: "Montant", acceptance: "Point de dépôt",
    cut: "A détacher avant le versement", treatment: "Date de la prestation",
  },
  it: {
    invoice: "Fattura", date: "Data", due: "Pagabile entro", vat: "N. IVA", provider: "Fornitore di prestazioni", item: "Prestazione", qty: "Quantità",
    price: "Prezzo", vatRate: "IVA", amount: "Importo", subtotal: "Subtotale", total: "Totale CHF", exempt: "escluso dall'imposta", cancelled: "ANNULLATA", discount: "Sconto", rounded: "(arrotondato a 5 cts.)",
    receipt: "Ricevuta", payment: "Sezione pagamento", account: "Conto / Pagabile a", reference: "Riferimento", info: "Informazioni supplementari",
    payableBy: "Pagabile da", payableByBlank: "Pagabile da (nome/indirizzo)", currency: "Valuta", sum: "Importo", acceptance: "Punto di accettazione",
    cut: "Da staccare prima del versamento", treatment: "Data della prestazione",
  },
  // Inglés: textos de la parte de pago según la guía de SIX (Swiss Implementation Guidelines QR-bill).
  en: {
    invoice: "Invoice", date: "Date", due: "Payable by", vat: "VAT No.", provider: "Service provider", item: "Service", qty: "Quantity",
    price: "Price", vatRate: "VAT", amount: "Amount", subtotal: "Subtotal", total: "Total CHF", exempt: "excluded from VAT", cancelled: "CANCELLED", discount: "Discount", rounded: "(rounded to 5 cts.)",
    receipt: "Receipt", payment: "Payment part", account: "Account / Payable to", reference: "Reference", info: "Additional information",
    payableBy: "Payable by", payableByBlank: "Payable by (name/address)", currency: "Currency", sum: "Amount", acceptance: "Acceptance point",
    cut: "Separate before paying in", treatment: "Date of service",
  },
};

export interface Creditor extends QrAddress {
  iban: string;
  vatNumber: string | null;
  language: Lang;
  /** Quien hizo el tratamiento (null: no se imprime). */
  provider: { name: string; gln: string | null } | null;
}
export interface Debtor { name: string; address: Omit<QrAddress, "name"> | null }

export interface PrintedInvoiceProps {
  number: string;
  issuedAt: Date;
  dueAt: Date;
  reference: string;
  creditor: Creditor;
  debtor: Debtor;
  /** Fecha de la prestación guardada al emitir (art. 26 al. 2 d LIVA): se imprime siempre. */
  serviceDate: Date;
  /** Factura anulada: se marca en grande y no lleva parte de pago. */
  cancelled?: boolean;
  lines: { description: string; quantity: string; unitPriceRappen: number; vatRateBp: number; lineTotalRappen: number; tardocCode: string | null; discountBp?: number }[];
  subtotalRappen: number;
  vatBreakdown: { rateBp: number; netRappen: number; vatRappen: number }[];
  totalRappen: number;
  /** Importe pendiente que va en la QR-factura (null = no se imprime la parte de pago, p. ej. ya cobrada). */
  payableRappen: number | null;
}

const d = (x: Date) => x.toLocaleDateString("de-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });
const amt = (r: number) => (r / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
const pct = (bp: number) => `${(bp / 100).toFixed(1)} %`;

function addressLines(a: { name: string } & Partial<Omit<QrAddress, "name">>) {
  return [a.name, [a.street, a.houseNumber].filter(Boolean).join(" "), [a.country !== "CH" ? `${a.country}-` : "", a.postalCode, " ", a.town].join("").trim()].filter((l) => l && l.trim());
}

/** Cruz suiza en el centro del código (7 × 7 mm sobre 46 × 46 mm). */
const SWISS_CROSS = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 19.8 19.8"><rect width="19.8" height="19.8" fill="#fff"/><rect x="1.4" y="1.4" width="17" height="17" fill="#000"/><rect x="8.3" y="4" width="3.3" height="11" fill="#fff"/><rect x="4.4" y="8.3" width="11" height="3.3" fill="#fff"/></svg>`;

export async function PrintedInvoice(p: PrintedInvoiceProps) {
  const t = T[p.creditor.language] ?? T.de;
  const reference = { type: p.reference.startsWith("RF") ? ("SCOR" as const) : ("QRR" as const), value: p.reference };
  const debtorQr = p.debtor.address ? { name: p.debtor.name, ...p.debtor.address } : null;
  // Sin nº de IVA la clínica no cobra IVA: no se imprime la columna (revisión fiscal S1).
  const showVat = !!p.creditor.vatNumber;
  const qrSvg = p.payableRappen && p.payableRappen > 0
    ? await QRCode.toString(qrPayload({ iban: p.creditor.iban, creditor: p.creditor, amountRappen: p.payableRappen, debtor: debtorQr, reference, message: `${t.invoice} ${p.number}` }), { type: "svg", errorCorrectionLevel: "M", margin: 0 })
    : null;
  const creditorLines = [formatIban(p.creditor.iban), ...addressLines(p.creditor)];
  const debtorLines = debtorQr ? addressLines(debtorQr) : null;
  const ref = formatReference(reference);

  return (
    <div className="print-only" style={{ position: "absolute", top: 0, left: 0, width: "210mm", height: "296mm", fontFamily: "Arial, Helvetica, sans-serif", color: "#000", background: "#fff" }}>
      <div style={{ padding: "18mm 18mm 0 22mm", fontSize: "10pt" }}>
        <div style={{ display: "flex", justifyContent: "space-between" }}>
          <div>
            {addressLines(p.creditor).map((l, i) => <div key={i} style={i === 0 ? { fontWeight: "bold", fontSize: "12pt" } : {}}>{l}</div>)}
            {p.creditor.vatNumber && <div style={{ marginTop: "2mm", fontSize: "8pt" }}>{t.vat} {p.creditor.vatNumber}</div>}
          </div>
          <div style={{ marginTop: "25mm", width: "80mm" }}>
            {(debtorLines ?? [p.debtor.name]).map((l, i) => <div key={i}>{l}</div>)}
          </div>
        </div>
        <h1 style={{ fontSize: "14pt", fontWeight: "bold", marginTop: "12mm" }}>{t.invoice} {p.number}</h1>
        {p.cancelled && <div data-testid="cancelled-mark" style={{ fontSize: "20pt", fontWeight: "bold", border: "0.6mm solid #000", display: "inline-block", padding: "1mm 4mm", marginTop: "2mm" }}>{t.cancelled}</div>}
        <div style={{ fontSize: "9pt", marginTop: "2mm" }}>
          {t.date}: {d(p.issuedAt)} · {t.due}: {d(p.dueAt)}
          <br /><span data-testid="service-date">{t.treatment}: {d(p.serviceDate)}</span>
          {p.creditor.provider && <><br />{t.provider}: {p.creditor.provider.name}{p.creditor.provider.gln ? ` · GLN ${p.creditor.provider.gln}` : ""}</>}
        </div>
        <table style={{ width: "100%", marginTop: "6mm", fontSize: "9pt", borderCollapse: "collapse" }}>
          <thead><tr style={{ borderBottom: "0.3mm solid #000", textAlign: "left" }}><th>{t.item}</th><th>{t.qty}</th><th>{t.price}</th>{showVat && <th>{t.vatRate}</th>}<th style={{ textAlign: "right" }}>{t.amount}</th></tr></thead>
          <tbody>
            {p.lines.map((l, i) => (
              <tr key={i} style={{ borderBottom: "0.1mm solid #999" }}>
                <td>{l.description}{l.tardocCode ? ` (TARDOC ${l.tardocCode})` : ""}{l.discountBp ? <span data-testid="printed-discount"> ({t.discount} {(l.discountBp / 100).toString()} %)</span> : ""}</td><td>{l.quantity}</td><td>{amt(l.unitPriceRappen)}</td>
                {showVat && <td>{l.vatRateBp ? pct(l.vatRateBp) : t.exempt}</td>}<td style={{ textAlign: "right" }}>{amt(l.lineTotalRappen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div style={{ marginLeft: "auto", width: "80mm", marginTop: "4mm", fontSize: "9pt" }}>
          <Row k={t.subtotal} v={amt(p.subtotalRappen)} />
          {p.vatBreakdown.filter((b) => b.rateBp > 0).map((b) => <Row key={b.rateBp} k={`${t.vatRate} ${pct(b.rateBp)} (${amt(b.netRappen)})`} v={amt(b.vatRappen)} />)}
          <Row k={`${t.total} ${t.rounded}`} v={amt(p.totalRappen)} bold />
        </div>
      </div>

      {qrSvg && (
        // Parte de pago: 210 × 105 mm abajo del todo. Recibo (62 mm) + sección de pago (148 mm).
        <div style={{ position: "absolute", bottom: 0, left: 0, width: "210mm", height: "105mm", display: "flex", borderTop: "0.2mm dashed #000" }}>
          <div style={{ position: "absolute", top: "-4mm", left: "2mm", fontSize: "7pt" }}>✂ {t.cut}</div>
          <div style={{ width: "62mm", padding: "5mm", borderRight: "0.2mm dashed #000", fontSize: "8pt", boxSizing: "border-box" }} data-testid="qr-receipt">
            <div style={{ fontSize: "11pt", fontWeight: "bold", marginBottom: "3mm" }}>{t.receipt}</div>
            <H6>{t.account}</H6>{creditorLines.map((l, i) => <div key={i}>{l}</div>)}
            <H6>{t.reference}</H6><div>{ref}</div>
            <H6>{debtorLines ? t.payableBy : t.payableByBlank}</H6>{debtorLines ? debtorLines.map((l, i) => <div key={i}>{l}</div>) : <div style={{ height: "20mm", border: "0.2mm solid #000" }} />}
            <div style={{ display: "flex", gap: "6mm", marginTop: "4mm" }}><div><H6>{t.currency}</H6>CHF</div><div><H6>{t.sum}</H6>{amt(p.payableRappen!)}</div></div>
            <div style={{ textAlign: "right", fontWeight: "bold", fontSize: "6pt", marginTop: "4mm" }}>{t.acceptance}</div>
          </div>
          <div style={{ width: "148mm", padding: "5mm", display: "flex", gap: "5mm", boxSizing: "border-box" }}>
            <div style={{ width: "51mm" }}>
              <div style={{ fontSize: "11pt", fontWeight: "bold", marginBottom: "5mm" }}>{t.payment}</div>
              <div style={{ position: "relative", width: "46mm", height: "46mm" }} data-testid="qr-code">
                <div style={{ width: "46mm", height: "46mm" }} dangerouslySetInnerHTML={{ __html: qrSvg.replace("<svg ", '<svg width="100%" height="100%" ') }} />
                <div style={{ position: "absolute", left: "19.5mm", top: "19.5mm", width: "7mm", height: "7mm" }} dangerouslySetInnerHTML={{ __html: SWISS_CROSS }} />
              </div>
              <div style={{ display: "flex", gap: "8mm", marginTop: "5mm", fontSize: "10pt" }}><div><H8>{t.currency}</H8>CHF</div><div><H8>{t.sum}</H8>{amt(p.payableRappen!)}</div></div>
            </div>
            <div style={{ fontSize: "10pt" }}>
              <H8>{t.account}</H8>{creditorLines.map((l, i) => <div key={i}>{l}</div>)}
              <H8>{t.reference}</H8><div>{ref}</div>
              <H8>{t.info}</H8><div>{t.invoice} {p.number}</div>
              <H8>{debtorLines ? t.payableBy : t.payableByBlank}</H8>{debtorLines ? debtorLines.map((l, i) => <div key={i}>{l}</div>) : <div style={{ width: "65mm", height: "25mm", border: "0.2mm solid #000" }} />}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const H6 = ({ children }: { children: React.ReactNode }) => <div style={{ fontSize: "6pt", fontWeight: "bold", marginTop: "2mm" }}>{children}</div>;
const H8 = ({ children }: { children: React.ReactNode }) => <div style={{ fontSize: "8pt", fontWeight: "bold", marginTop: "3mm" }}>{children}</div>;
const Row = ({ k, v, bold }: { k: string; v: string; bold?: boolean }) => (
  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: bold ? "bold" : "normal" }}><span>{k}</span><span>{v}</span></div>
);
