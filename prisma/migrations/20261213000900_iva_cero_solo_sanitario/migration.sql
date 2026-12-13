-- IVA 0 % solo en prestaciones de profesionales sanitarios (ronda de 117 pruebas, 77: un HydraFacial hecho por
-- una esteticista se emitía «sin IVA» y la factura decía «von der Steuer ausgenommen»).
--
-- La exclusión del IVA de la asistencia sanitaria (art. 21 al. 2 núm. 3 LIVA, art. 35 OIVA) solo cubre a
-- profesionales sanitarios con autorización (médicos, enfermería…), y lo estético solo si lo hace el médico en
-- persona (art. 34 al. 3 a OIVA; eso ya lo calcula src/lib/vat.ts). Una esteticista, recepción o una dirección
-- sin GLN nunca prestan asistencia sanitaria: si un centro inscrito en el IVA les pone una línea al 0 %,
-- la factura NO se emite.
--
-- Comprobación en la base (también si alguien se salta la aplicación), en el paso de borrador a emitida.

CREATE FUNCTION is_health_professional(user_id TEXT) RETURNS BOOLEAN AS $$
  SELECT is_physician(user_id) OR EXISTS (SELECT 1 FROM "User" u WHERE u."id" = user_id AND u."role" = 'NURSE');
$$ LANGUAGE sql STABLE;

CREATE FUNCTION invoice_zero_vat_needs_health_professional() RETURNS trigger AS $$
BEGIN
  IF NEW."status" = 'ISSUED' AND OLD."status" = 'DRAFT' AND NEW."billingType" = 'PRIVATE'
     AND EXISTS (SELECT 1 FROM "Clinic" c WHERE c."id" = NEW."clinicId" AND c."vatRegistered")
     AND EXISTS (SELECT 1 FROM "InvoiceLine" l WHERE l."invoiceId" = NEW."id" AND l."vatRateBp" = 0)
     AND (NEW."providerId" IS NULL OR NOT is_health_professional(NEW."providerId")) THEN
    RAISE EXCEPTION 'IVA 0 %% solo en prestaciones de un profesional sanitario (médico o enfermería): esta factura lleva una línea sin IVA y la hizo otra persona'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'Invoice_zero_vat_health_professional';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER invoice_zero_vat_needs_health_professional BEFORE UPDATE OF "status" ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION invoice_zero_vat_needs_health_professional();
