-- Revisión de especialista de la PR 36 (13/12/2026).

-- O2. La línea de abono que deja a cero lo que queda de una línea de la factura lleva el RESTO de su importe:
-- con descuento (o cantidad con decimales) la suma de los redondeos parciales no da el importe de la línea y la
-- factura no se podía abonar entera nunca. Las demás líneas de abono siguen con cs_line_net.
CREATE OR REPLACE FUNCTION public.credit_note_line_check() RETURNS trigger AS $$
DECLARE il RECORD; note_invoice TEXT; already NUMERIC; already_net BIGINT;
BEGIN
  SELECT "invoiceId" INTO note_invoice FROM public."CreditNote" WHERE "id" = NEW."creditNoteId";
  SELECT "invoiceId", "quantity", "unitPriceRappen", "vatRateBp", "discountBp", "lineTotalRappen" INTO il FROM public."InvoiceLine" WHERE "id" = NEW."invoiceLineId";
  IF NOT FOUND OR il."invoiceId" IS DISTINCT FROM note_invoice THEN
    RAISE EXCEPTION 'La línea abonada tiene que ser de la factura del abono';
  END IF;
  IF NEW."unitPriceRappen" <> il."unitPriceRappen" OR NEW."vatRateBp" <> il."vatRateBp" OR NEW."discountBp" <> il."discountBp" THEN
    RAISE EXCEPTION 'El abono lleva el mismo precio y el mismo IVA que la factura (y el mismo descuento)';
  END IF;
  SELECT COALESCE(SUM("quantity"), 0), COALESCE(SUM("lineTotalRappen"), 0) INTO already, already_net
    FROM public."CreditNoteLine" WHERE "invoiceLineId" = NEW."invoiceLineId";
  IF already + NEW."quantity" > il."quantity" THEN
    RAISE EXCEPTION 'No se puede abonar más cantidad de la facturada';
  END IF;
  IF already + NEW."quantity" = il."quantity" THEN
    IF NEW."lineTotalRappen" <> il."lineTotalRappen" - already_net THEN
      RAISE EXCEPTION 'Importe de la línea del abono incorrecto (la última parte lleva el resto de la línea)';
    END IF;
  ELSIF NEW."lineTotalRappen" <> public.cs_line_net(NEW."quantity", NEW."unitPriceRappen", NEW."discountBp") THEN
    RAISE EXCEPTION 'Importe de la línea del abono incorrecto';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- m3 y m2. Toda línea (con o sin descuento) lleva exactamente cantidad × precio − descuento (sin «descuentos
-- escondidos»), y una factura TARDOC no lleva descuentos (su precio lo fija la tarifa).
CREATE OR REPLACE FUNCTION public.invoice_line_discount_check() RETURNS trigger AS $$
DECLARE bt TEXT;
BEGIN
  IF NEW."lineTotalRappen" <> public.cs_line_net(NEW."quantity", NEW."unitPriceRappen", NEW."discountBp") THEN
    RAISE EXCEPTION 'Importe de la línea con descuento incorrecto';
  END IF;
  IF NEW."discountBp" > 0 THEN
    IF NEW."lineTotalRappen" <= 0 THEN
      RAISE EXCEPTION 'Con ese descuento la línea queda a 0 CHF';
    END IF;
    SELECT "billingType"::text INTO bt FROM public."Invoice" WHERE "id" = NEW."invoiceId";
    IF bt = 'TARDOC' THEN
      RAISE EXCEPTION 'Una factura TARDOC no lleva descuentos: su precio lo fija la tarifa';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- O3. La anamnesis es documentación clínica: cada versión es inalterable y no se borra (como notas,
-- consentimientos e inyectables). Se corrige guardando una versión nueva.
CREATE FUNCTION public.anamnesis_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Una anamnesis guardada no se cambia ni se borra: se guarda una versión nueva';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER anamnesis_immutable BEFORE UPDATE OR DELETE ON "Anamnesis" FOR EACH ROW EXECUTE FUNCTION public.anamnesis_immutable();
CREATE TRIGGER anamnesis_no_truncate BEFORE TRUNCATE ON "Anamnesis" FOR EACH STATEMENT EXECUTE FUNCTION public.clinical_no_truncate();

-- m4. El autor de una nota no cambia y es de la misma clínica que la paciente.
CREATE OR REPLACE FUNCTION public.clinical_note_kind_check() RETURNS trigger AS $$
DECLARE author_role TEXT; author_clinic TEXT; patient_clinic TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."kind" IS DISTINCT FROM OLD."kind" THEN
      RAISE EXCEPTION 'El tipo de una nota no se puede cambiar';
    END IF;
    IF NEW."authorId" IS DISTINCT FROM OLD."authorId" OR NEW."patientId" IS DISTINCT FROM OLD."patientId" THEN
      RAISE EXCEPTION 'El autor y la paciente de una nota no se pueden cambiar';
    END IF;
    RETURN NEW;
  END IF;
  SELECT "role"::text, "clinicId" INTO author_role, author_clinic FROM public."User" WHERE "id" = NEW."authorId";
  SELECT "clinicId" INTO patient_clinic FROM public."Patient" WHERE "id" = NEW."patientId";
  IF author_clinic IS DISTINCT FROM patient_clinic THEN
    RAISE EXCEPTION 'El autor de una nota tiene que ser de la clínica de la paciente';
  END IF;
  IF author_role = 'THERAPIST' AND NEW."kind" <> 'TREATMENT' THEN
    RAISE EXCEPTION 'Una esteticista solo escribe notas de tratamiento';
  END IF;
  IF NEW."kind" = 'TREATMENT' AND author_role IS DISTINCT FROM 'THERAPIST' THEN
    RAISE EXCEPTION 'Las notas de tratamiento son de la esteticista';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
