-- Clínicas o centros no inscritos en el IVA (2ª ronda de pruebas N1, revisión fiscal R4): facturan sin IVA.
-- Una clínica nueva empieza «no sujeta» hasta que dirección pone su nº de IVA en Ajustes › Facturación.
ALTER TABLE "Clinic" ADD COLUMN "vatRegistered" BOOLEAN NOT NULL DEFAULT false;
-- Las que ya tienen nº de IVA siguen inscritas.
UPDATE "Clinic" SET "vatRegistered" = true WHERE "vatNumber" IS NOT NULL;
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_vat_registration"
  CHECK (("vatRegistered" AND "vatNumber" IS NOT NULL) OR (NOT "vatRegistered" AND "vatNumber" IS NULL));

-- Una línea con IVA solo en facturas de quien está inscrito en el IVA (el IVA facturado se debe igual, art. 27 al. 2 LIVA).
CREATE FUNCTION invoice_line_vat_registered() RETURNS trigger AS $$
BEGIN
  IF NEW."vatRateBp" > 0 AND NOT EXISTS (
       SELECT 1 FROM "Invoice" i JOIN "Clinic" c ON c."id" = i."clinicId"
       WHERE i."id" = NEW."invoiceId" AND c."vatRegistered") THEN
    RAISE EXCEPTION 'Este centro no está inscrito en el IVA: las líneas van sin IVA';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_line_vat_registered BEFORE INSERT OR UPDATE ON "InvoiceLine" FOR EACH ROW EXECUTE FUNCTION invoice_line_vat_registered();
