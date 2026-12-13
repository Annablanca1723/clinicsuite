// Módulo CLÍNICO — punto de entrada público.
// Tablas propias: ClinicalNote, Consent, ConsentTemplate, InjectionRecord, ClinicalPhoto, ClinicalHold.
// Publica: injection.recorded.
export {
  getClinicalRecord,
  createNote,
  updateNote,
  signNote,
  listConsentTemplates,
  collectConsent,
  consentText,
  validTreatmentConsents,
  revokeConsent,
  recordInjection,
  exportClinical,
} from "./service";
export {
  MAX_PHOTO_BYTES,
  RETRACT_REASONS,
  RETRACTED_ACCESS_REASONS,
  exportPhotoFiles,
  exportPhotoList,
  hasPhotoConsent,
  listRetractedPhotos,
  assertRetractedViewer,
  uploadPhoto,
  listPhotos,
  readPhoto,
  retractPhoto,
  placeLegalHold,
  activeLegalHold,
  releaseLegalHold,
  patientsWithClinicalActivitySince,
  photosEligibleForDestruction,
  destroyPhotos,
  retryBlobRemoval,
} from "./photos";
export type { RetractReason, RetractedAccessReason } from "./photos";
export type { ValidTreatmentConsent } from "./service";
