// Módulo CLÍNICO — punto de entrada público.
// Tablas propias: ClinicalNote, Consent, ConsentTemplate, InjectionRecord.
// Publica: injection.recorded.
export {
  getClinicalRecord,
  createNote,
  updateNote,
  signNote,
  listConsentTemplates,
  collectConsent,
  revokeConsent,
  recordInjection,
  exportClinical,
} from "./service";
