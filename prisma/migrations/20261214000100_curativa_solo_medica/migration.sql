-- Revisión PR 37, C1: «Asistencia sanitaria curativa» es un dato de salud. En la edición estética (SalonSuite)
-- no existe: la base rechaza la marca en cualquier línea de factura de una clínica BEAUTY, venga de donde venga.
CREATE OR REPLACE FUNCTION public.invoice_line_curative_medical_only() RETURNS trigger AS $$
BEGIN
  IF NEW."curative" AND public.clinic_edition((SELECT i."clinicId" FROM public."Invoice" i WHERE i."id" = NEW."invoiceId")) = 'BEAUTY' THEN
    RAISE EXCEPTION 'La edición estética no marca «asistencia sanitaria curativa» (es un dato de salud)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER invoice_line_curative_medical_only
  BEFORE INSERT OR UPDATE OF "curative", "invoiceId" ON "InvoiceLine"
  FOR EACH ROW EXECUTE FUNCTION public.invoice_line_curative_medical_only();
