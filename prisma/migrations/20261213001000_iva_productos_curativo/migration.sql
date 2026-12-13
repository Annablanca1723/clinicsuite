-- Pendientes fiscales de la PR 24 (revisión fiscal, revisiones/revision-pr24-iva-esteticista.md), antes del piloto:
--  R1  el profesional que justifica el 0 % tiene que ser de la MISMA clínica que la factura;
--  R2  una línea de PRODUCTO nunca va al 0 % en un centro inscrito (cosmética 8,1 %, medicamento 2,6 %),
--      aunque la factura la firme un médico;
--  R3  si trata enfermería, cada línea al 0 % tiene que estar marcada «Asistencia sanitaria curativa (no estética)»
--      (art. 21 al. 2 núm. 3 LIVA, art. 35 OIVA; lo estético de enfermería va al 8,1 %, art. 34 al. 3 a OIVA).
-- Todo se comprueba al pasar de borrador a emitida, también si alguien escribe directamente en la base.
-- Las funciones llaman a las demás con el esquema delante (public.): pg_restore usa search_path=pg_catalog.

CREATE TYPE "InvoiceLineKind" AS ENUM ('SERVICE', 'PRODUCT');
ALTER TABLE "InvoiceLine"
  ADD COLUMN "kind" "InvoiceLineKind" NOT NULL DEFAULT 'SERVICE',
  ADD COLUMN "curative" BOOLEAN NOT NULL DEFAULT false;
-- La marca «curativa» solo tiene sentido en un tratamiento sin IVA.
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_curative_only_zero_vat_service"
  CHECK (NOT "curative" OR ("vatRateBp" = 0 AND "kind" = 'SERVICE'));

CREATE FUNCTION public.is_physician_of_clinic(user_id TEXT, clinic_id TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."User" u
    WHERE u."id" = user_id AND u."clinicId" = clinic_id
      AND (u."role" = 'DOCTOR' OR (u."role" = 'OWNER' AND u."gln" IS NOT NULL))
  );
$$ LANGUAGE sql STABLE;

CREATE FUNCTION public.is_health_professional_of_clinic(user_id TEXT, clinic_id TEXT) RETURNS BOOLEAN AS $$
  SELECT public.is_physician_of_clinic(user_id, clinic_id)
      OR EXISTS (SELECT 1 FROM public."User" u WHERE u."id" = user_id AND u."clinicId" = clinic_id AND u."role" = 'NURSE');
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.invoice_zero_vat_needs_health_professional() RETURNS trigger AS $$
BEGIN
  IF NEW."status" = 'ISSUED' AND OLD."status" = 'DRAFT'
     AND EXISTS (SELECT 1 FROM public."Clinic" c WHERE c."id" = NEW."clinicId" AND c."vatRegistered") THEN
    -- R2: productos, en cualquier tipo de factura.
    IF EXISTS (SELECT 1 FROM public."InvoiceLine" l WHERE l."invoiceId" = NEW."id" AND l."kind" = 'PRODUCT' AND l."vatRateBp" = 0) THEN
      RAISE EXCEPTION 'Un producto nunca va sin IVA (cosmética 8,1 %%, medicamento 2,6 %%)'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'Invoice_product_zero_vat';
    END IF;
    IF NEW."billingType" = 'PRIVATE'
       AND EXISTS (SELECT 1 FROM public."InvoiceLine" l WHERE l."invoiceId" = NEW."id" AND l."vatRateBp" = 0) THEN
      -- R1: médico o enfermería de esta misma clínica.
      IF NEW."providerId" IS NULL OR NOT public.is_health_professional_of_clinic(NEW."providerId", NEW."clinicId") THEN
        RAISE EXCEPTION 'IVA 0 %% solo en prestaciones de un profesional sanitario (médico o enfermería) de esta clínica'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'Invoice_zero_vat_health_professional';
      END IF;
      -- R3: si no es médico (es enfermería), cada línea sin IVA marcada como curativa.
      IF NOT public.is_physician_of_clinic(NEW."providerId", NEW."clinicId")
         AND EXISTS (SELECT 1 FROM public."InvoiceLine" l WHERE l."invoiceId" = NEW."id" AND l."vatRateBp" = 0 AND NOT l."curative") THEN
        RAISE EXCEPTION 'Enfermería: una línea sin IVA tiene que estar marcada como asistencia sanitaria curativa (no estética)'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'Invoice_zero_vat_nurse_curative';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- La versión sin clínica ya no la usa nadie: fuera, para que nadie la vuelva a usar por error.
DROP FUNCTION public.is_health_professional(TEXT);
