-- Facturas válidas (pruebas de usuaria F5, F7): direcciones estructuradas, IBAN, vencimiento, referencia
-- de pago y copia de quién factura y a quién al emitir (art. 26 LIVA; QR-factura con dirección tipo S).

-- Clínica: datos de facturación.
ALTER TABLE "Clinic" ADD COLUMN "country" TEXT NOT NULL DEFAULT 'CH',
ADD COLUMN "houseNumber" TEXT,
ADD COLUMN "iban" TEXT,
ADD COLUMN "paymentTermDays" INTEGER NOT NULL DEFAULT 30,
ADD COLUMN "postalCode" TEXT,
ADD COLUMN "street" TEXT,
ADD COLUMN "town" TEXT;
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_payment_term" CHECK ("paymentTermDays" BETWEEN 0 AND 120);
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_country" CHECK ("country" ~ '^[A-Z]{2}$');

-- Paciente: dirección estructurada. La antigua dirección en texto libre pasa a «calle» para revisarla.
ALTER TABLE "Patient" ADD COLUMN "country" TEXT NOT NULL DEFAULT 'CH',
ADD COLUMN "houseNumber" TEXT,
ADD COLUMN "postalCode" TEXT,
ADD COLUMN "street" TEXT,
ADD COLUMN "town" TEXT;
UPDATE "Patient" SET "street" = "address" WHERE "address" IS NOT NULL;
ALTER TABLE "Patient" DROP COLUMN "address";
ALTER TABLE "Patient" ADD CONSTRAINT "Patient_country" CHECK ("country" ~ '^[A-Z]{2}$');

-- Factura: vencimiento, referencia y copias al emitir.
ALTER TABLE "Invoice" ADD COLUMN "creditorSnapshot" JSONB,
ADD COLUMN "debtorSnapshot" JSONB,
ADD COLUMN "dueAt" TIMESTAMP(3),
ADD COLUMN "paymentReference" TEXT;

-- Una factura se emite con vencimiento, referencia y copia del emisor; una vez emitida, lo que dice la
-- factura (número, fecha, importes, partes, vencimiento, referencia) ya no cambia: solo su estado de cobro.
CREATE FUNCTION invoice_issued_frozen() RETURNS trigger AS $$
BEGIN
  -- (Un borrador anulado nunca se emitió: no lleva número ni datos de pago.)
  IF NEW."status" IN ('ISSUED', 'PAID') AND (TG_OP = 'INSERT' OR OLD."status" = 'DRAFT')
     AND (NEW."dueAt" IS NULL OR NEW."paymentReference" IS NULL OR NEW."creditorSnapshot" IS NULL OR NEW."number" IS NULL OR NEW."issuedAt" IS NULL) THEN
    RAISE EXCEPTION 'Una factura se emite con número, fecha, vencimiento, referencia de pago y datos del emisor';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" <> 'DRAFT' AND (
       (NEW."number", NEW."issuedAt", NEW."clinicId", NEW."patientId", NEW."billingType", NEW."subtotalRappen", NEW."vatRappen",
        NEW."totalRappen", NEW."dueAt", NEW."paymentReference", NEW."creditorSnapshot", NEW."debtorSnapshot")
       IS DISTINCT FROM
       (OLD."number", OLD."issuedAt", OLD."clinicId", OLD."patientId", OLD."billingType", OLD."subtotalRappen", OLD."vatRappen",
        OLD."totalRappen", OLD."dueAt", OLD."paymentReference", OLD."creditorSnapshot", OLD."debtorSnapshot")) THEN
    RAISE EXCEPTION 'Una factura emitida no se puede cambiar: se anula y se hace otra';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_issued_frozen BEFORE INSERT OR UPDATE ON "Invoice" FOR EACH ROW EXECUTE FUNCTION invoice_issued_frozen();

-- Las líneas de una factura emitida tampoco cambian.
CREATE FUNCTION invoice_line_frozen() RETURNS trigger AS $$
DECLARE st TEXT;
BEGIN
  SELECT "status" INTO st FROM "Invoice" WHERE "id" = COALESCE(NEW."invoiceId", OLD."invoiceId");
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Las líneas de una factura emitida no se pueden cambiar';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW."unitPriceRappen" < 0 OR NEW."quantity" <= 0 THEN
    RAISE EXCEPTION 'Precio o cantidad no válidos';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_line_frozen BEFORE INSERT OR UPDATE OR DELETE ON "InvoiceLine" FOR EACH ROW EXECUTE FUNCTION invoice_line_frozen();
