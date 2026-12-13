// Módulo CAJA Y FACTURAS — punto de entrada público.
// Tablas propias: Invoice, InvoiceLine, Payment, InvoiceCounter, CreditNote, CreditNoteLine, CreditNoteCounter.
// Escucha: appointment.completed (crea la factura en borrador).
import { subscribe } from "@/lib/events";
import { onAppointmentCompleted } from "./service";

export function registerBillingSubscriptions() {
  subscribe("appointment.completed", "billing", onAppointmentCompleted);
}

export {
  listInvoices,
  openInvoiceCount,
  INVOICE_PAGE_SIZE,
  isOverdue,
  type InvoiceFilter,
  listPatientInvoices,
  invoiceForAppointment,
  getInvoice,
  createInvoice,
  addLine,
  removeLine,
  listProviders,
  setInvoiceService,
  setInvoiceLanguage,
  issueInvoice,
  registerPayment,
  cancelInvoice,
  creditInvoice,
  getCreditNote,
  invoiceBalance,
  type CreditSelection,
  dailyCash,
  exportBilling,
  patientsWithActivitySince,
} from "./service";
export { qrPayload, formatReference, referenceFor, qrReference, scorReference, mod10Recursive, type QrAddress, type QrBillData } from "./qrbill";
