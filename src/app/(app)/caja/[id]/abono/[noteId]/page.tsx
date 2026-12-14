// Abono (nota de crédito, art. 41 LIVA) impreso: documento propio con su número, la referencia a la factura que
// corrige y lo abonado por tipo de IVA. Va en el idioma de la factura (el del cantón de la clínica al emitirla).
import Link from "next/link";
import { requireCtx } from "@/lib/session";
import { orNotFound } from "@/lib/pages";
import { getCreditNote } from "@/modules/billing";
import { Flash } from "@/components/flash";
import { PrintButton } from "@/components/print-button";
import type { Creditor, Debtor } from "../../printed-invoice";

type Lang = "de" | "fr" | "it" | "en";
const T: Record<Lang, Record<string, string>> = {
  de: {
    title: "Rechnungskorrektur / Gutschrift", date: "Datum", ref: "Korrektur zu Rechnung", of: "vom", treatment: "Leistungsdatum", vat: "MWST-Nr.", item: "Leistung", qty: "Menge",
    price: "Preis", vatRate: "MWST", amount: "Betrag", subtotal: "Zwischentotal", total: "Gutschrift total CHF", exempt: "von der Steuer ausgenommen", discount: "Rabatt",
    refund: "Zurückerstattet", CASH: "bar", CARD: "Karte", TWINT: "TWINT", TRANSFER: "Überweisung",
  },
  fr: {
    title: "Note de crédit", date: "Date", ref: "Correction de la facture", of: "du", treatment: "Date de la prestation", vat: "N° TVA", item: "Prestation", qty: "Quantité",
    price: "Prix", vatRate: "TVA", amount: "Montant", subtotal: "Sous-total", total: "Total du crédit CHF", exempt: "exclu du champ de l'impôt", discount: "Rabais",
    refund: "Remboursé", CASH: "en espèces", CARD: "carte", TWINT: "TWINT", TRANSFER: "virement",
  },
  it: {
    title: "Nota di credito", date: "Data", ref: "Rettifica della fattura", of: "del", treatment: "Data della prestazione", vat: "N. IVA", item: "Prestazione", qty: "Quantità",
    price: "Prezzo", vatRate: "IVA", amount: "Importo", subtotal: "Subtotale", total: "Totale nota di credito CHF", exempt: "escluso dall'imposta", discount: "Sconto",
    refund: "Rimborsato", CASH: "in contanti", CARD: "carta", TWINT: "TWINT", TRANSFER: "bonifico",
  },
  // Inglés (facturas en inglés, PR 32). Actos médicos: «excluded from VAT» (art. 21 LIVA), no «exempt» (art. 23).
  en: {
    title: "Invoice correction / Credit note", date: "Date", ref: "Correction of invoice", of: "of", treatment: "Date of service", vat: "VAT No.", item: "Service", qty: "Quantity",
    price: "Price", vatRate: "VAT", amount: "Amount", subtotal: "Subtotal", total: "Total credit CHF", exempt: "excluded from VAT", discount: "Discount",
    refund: "Refunded", CASH: "cash", CARD: "card", TWINT: "TWINT", TRANSFER: "bank transfer",
  },
};
const d = (x: Date) => x.toLocaleDateString("de-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });
const amt = (r: number) => (r / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
const pct = (bp: number) => `${(bp / 100).toFixed(1)} %`;

export default async function CreditNotePage({ params, searchParams }: { params: Promise<{ id: string; noteId: string }>; searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("billing.view");
  const { id, noteId } = await params;
  const sp = await searchParams;
  const note = await orNotFound(getCreditNote(ctx, id, noteId));
  const creditor = note.invoice.creditorSnapshot as unknown as Creditor;
  const debtor = note.invoice.debtorSnapshot as unknown as Debtor;
  const t = T[creditor.language as Lang] ?? T.de;
  const showVat = !!creditor.vatNumber;
  const addr = (a: { name: string; street?: string | null; houseNumber?: string | null; postalCode?: string; town?: string }) =>
    [a.name, [a.street, a.houseNumber].filter(Boolean).join(" "), [a.postalCode, a.town].filter(Boolean).join(" ")].filter((l) => l && l.trim());
  // IVA por tipo: el último abono de una factura lleva lo que falta de cada tipo (cuadra exacto con la factura).
  const byRate = note.vatBreakdown;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="no-print"><Flash sp={sp} /></div>
      <div className="no-print flex items-center justify-between">
        <Link href={`/caja/${id}`} className="text-sm text-stone-500 underline">← Factura {note.invoice.number}</Link>
        <PrintButton />
      </div>
      <p className="no-print text-sm text-stone-600">Motivo (interno, no se imprime): {note.reason}</p>
      <section className="card space-y-6 bg-white text-black" data-testid="credit-note" style={{ fontFamily: "Arial, Helvetica, sans-serif" }}>
        <div className="flex justify-between text-sm">
          <div>
            {addr(creditor).map((l, i) => <div key={i} className={i === 0 ? "text-base font-bold" : ""}>{l}</div>)}
            {creditor.vatNumber && <div className="mt-1 text-xs">{t.vat} {creditor.vatNumber}</div>}
          </div>
          <div className="mt-16 w-64">{(debtor.address ? addr({ name: debtor.name, ...debtor.address }) : [debtor.name]).map((l, i) => <div key={i}>{l}</div>)}</div>
        </div>
        <div>
          <h1 className="text-lg font-bold">{t.title} {note.number}</h1>
          <div className="text-sm">
            {t.date}: {d(note.issuedAt)}
            <br /><span data-testid="credit-ref">{t.ref} {note.invoice.number} {t.of} {note.invoice.issuedAt ? d(note.invoice.issuedAt) : ""}</span>
            {note.invoice.serviceDate && <><br />{t.treatment}: {d(note.invoice.serviceDate)}</>}
          </div>
        </div>
        <table className="w-full text-sm">
          <thead><tr className="border-b border-black text-left"><th>{t.item}</th><th>{t.qty}</th><th>{t.price}</th>{showVat && <th>{t.vatRate}</th>}<th className="text-right">{t.amount}</th></tr></thead>
          <tbody>
            {note.lines.map((l) => (
              <tr key={l.id} className="border-b border-stone-300">
                <td>{l.description}{l.discountBp > 0 && ` (${t.discount} ${(l.discountBp / 100).toString()} %)`}</td><td>{l.quantity.toString()}</td><td>{amt(l.unitPriceRappen)}</td>
                {showVat && <td>{l.vatRateBp ? pct(l.vatRateBp) : t.exempt}</td>}<td className="text-right">{amt(l.lineTotalRappen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="ml-auto w-80 space-y-1 text-sm">
          <Row k={t.subtotal} v={amt(note.subtotalRappen)} />
          {showVat && byRate.filter((b) => b.rateBp > 0).map((b) => <Row key={b.rateBp} k={`${t.vatRate} ${pct(b.rateBp)} (${amt(b.netRappen)})`} v={amt(b.vatRappen)} />)}
          <Row k={t.total} v={amt(note.totalRappen)} bold />
          {note.refundRappen > 0 && note.refundMethod && <Row k={`${t.refund} (${t[note.refundMethod]})`} v={amt(note.refundRappen)} />}
        </div>
      </section>
    </div>
  );
}

const Row = ({ k, v, bold }: { k: string; v: string; bold?: boolean }) => (
  <div className={`flex justify-between ${bold ? "font-bold" : ""}`}><span>{k}</span><span>{v}</span></div>
);
