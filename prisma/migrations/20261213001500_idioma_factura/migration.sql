-- Idioma de la factura elegible (revisión fiscal PR 13, S3; ronda de 117 pruebas, 72): en cantones bilingües
-- (VS, FR, BE, GR) o para pacientes de otra lengua. La QR-factura admite alemán, francés, italiano e inglés.
ALTER TABLE "Invoice" ADD COLUMN "language" TEXT;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_language_valid" CHECK ("language" IS NULL OR "language" IN ('de', 'fr', 'it', 'en'));
