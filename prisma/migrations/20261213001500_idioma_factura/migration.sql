-- Idioma de la factura elegible (revisión fiscal PR 13, S3; ronda de 117 pruebas, 72): en cantones bilingües
-- (VS, FR, BE, GR) o para pacientes de otra lengua. La QR-factura admite alemán, francés, italiano e inglés.
ALTER TABLE "Invoice" ADD COLUMN "language" TEXT;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_language_valid" CHECK ("language" IS NULL OR "language" IN ('de', 'fr', 'it', 'en'));

-- El idioma solo se elige en el borrador: emitida la factura, ya no cambia (revisión fiscal PR 32, recomendación).
CREATE FUNCTION public.invoice_language_frozen() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' AND NEW."language" IS DISTINCT FROM OLD."language" THEN
    RAISE EXCEPTION 'El idioma de una factura emitida no se cambia';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_language_frozen BEFORE UPDATE OF "language" ON "Invoice" FOR EACH ROW EXECUTE FUNCTION public.invoice_language_frozen();
