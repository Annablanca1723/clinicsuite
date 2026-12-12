-- AlterTable
ALTER TABLE "ConsentTemplate" ADD COLUMN     "productIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Todo consentimiento nuevo lleva la firma de la paciente (trazo en la tablet). NOT VALID: no se
-- revisan los antiguos de la demo, pero ninguno nuevo puede guardarse sin firma.
ALTER TABLE "Consent" ADD CONSTRAINT "Consent_signature_required" CHECK ("signatureData" IS NOT NULL) NOT VALID;
