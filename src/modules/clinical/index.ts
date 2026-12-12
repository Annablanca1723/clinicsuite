// Módulo CLÍNICO — punto de entrada público.
// Tablas propias: ClinicalNote, Consent, ConsentTemplate, InjectionRecord, ClinicalPhoto.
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
export { MAX_PHOTO_BYTES, hasPhotoConsent, uploadPhoto, listPhotos, readPhoto, retractPhoto } from "./photos";
