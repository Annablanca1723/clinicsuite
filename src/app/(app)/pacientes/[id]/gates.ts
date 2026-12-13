// Qué formularios de la ficha se pueden ofrecer según lo que se haya cargado (cierre seguro, «en bloques»).
// Ante la duda, no se ofrece: el servidor y la base vuelven a comprobarlo todo, pero la persona tiene que VER
// la información de seguridad antes de actuar. Cada formulario declara TODO lo que necesita (tipos obligatorios).
import { failed, type Loaded } from "@/lib/blocks";

type L = Loaded<unknown>;

/** Registrar una inyección: historia, avisos, anamnesis (la casilla «He revisado la anamnesis» exige verla;
 *  revisión clínica PR 21, A1), consentimientos vigentes, lotes y médicos. */
export const injectionBlockers = (b: { record: L; warnings: L; anamneses: L; validConsents: L; lots: L; doctors: L }) =>
  failed(b.record, b.warnings, b.anamneses, b.validConsents, b.lots, b.doctors);

/** Firmar un consentimiento: plantillas (texto completo) y médicos (quién informa). */
export const consentBlockers = (b: { templates: L; doctors: L }) => failed(b.templates, b.doctors);

/** Subir fotos: solo si se sabe que hay consentimiento de fotos. */
export const photoUploadBlockers = (b: { photoConsent: L }) => failed(b.photoConsent);
