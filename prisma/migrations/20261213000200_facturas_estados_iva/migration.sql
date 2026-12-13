-- Revisión fiscal de la PR 13: estados de la factura en la base, líneas atadas a su factura, fecha de la
-- prestación y profesional guardados al emitir, IVA según quién hace el tratamiento.

-- CreateEnum
CREATE TYPE "ServiceVatRule" AS ENUM ('FIXED', 'AESTHETIC');

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "providerId" TEXT,
ADD COLUMN     "serviceDate" DATE;

-- AlterTable
ALTER TABLE "Service" ADD COLUMN     "vatRule" "ServiceVatRule" NOT NULL DEFAULT 'FIXED';

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Facturas ya existentes: fecha y profesional de la cita (o la fecha de emisión) para que todas los tengan.
-- (Se desactiva un momento el trigger de inmutabilidad: es una migración, no un cambio de la factura.)
ALTER TABLE "Invoice" DISABLE TRIGGER invoice_issued_frozen;
UPDATE "Invoice" i SET "serviceDate" = (a."startsAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Zurich')::date, "providerId" = a."practitionerId"
  FROM "Appointment" a WHERE a."id" = i."appointmentId";
UPDATE "Invoice" SET "serviceDate" = ("issuedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Zurich')::date
  WHERE "serviceDate" IS NULL AND "issuedAt" IS NOT NULL;
ALTER TABLE "Invoice" ENABLE TRIGGER invoice_issued_frozen;

-- M1 + M3 + M4: transiciones permitidas, requisitos al emitir y contenido inmutable una vez emitida.
CREATE OR REPLACE FUNCTION invoice_issued_frozen() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW."status" <> 'DRAFT' THEN
    RAISE EXCEPTION 'Una factura se crea en borrador y después se emite';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'DRAFT' AND NEW."status" IN ('ISSUED', 'CANCELLED')) OR
       (OLD."status" = 'ISSUED' AND NEW."status" IN ('PAID', 'CANCELLED'))) THEN
    RAISE EXCEPTION 'Cambio de estado de factura no permitido (% → %): una factura anulada o cobrada no vuelve atrás', OLD."status", NEW."status";
  END IF;
  -- Al emitir (de borrador a emitida): todo lo que exige una factura válida.
  IF TG_OP = 'UPDATE' AND OLD."status" = 'DRAFT' AND NEW."status" = 'ISSUED' THEN
    IF NEW."dueAt" IS NULL OR NEW."paymentReference" IS NULL OR NEW."creditorSnapshot" IS NULL OR NEW."number" IS NULL
       OR NEW."issuedAt" IS NULL OR NEW."serviceDate" IS NULL THEN
      RAISE EXCEPTION 'Una factura se emite con número, fecha, fecha de la prestación, vencimiento, referencia de pago y datos del emisor';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "InvoiceLine" WHERE "invoiceId" = NEW."id") THEN
      RAISE EXCEPTION 'La factura no tiene líneas';
    END IF;
    -- El IVA que figura en una factura se debe aunque no correspondiera (art. 27 al. 2 LIVA).
    IF (NEW."vatRappen" > 0 OR EXISTS (SELECT 1 FROM "InvoiceLine" WHERE "invoiceId" = NEW."id" AND "vatRateBp" > 0))
       AND COALESCE(NEW."creditorSnapshot"->>'vatNumber', '') = '' THEN
      RAISE EXCEPTION 'Una factura con IVA necesita el nº de IVA de la clínica';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" <> 'DRAFT' AND (
       (NEW."number", NEW."issuedAt", NEW."clinicId", NEW."patientId", NEW."billingType", NEW."subtotalRappen", NEW."vatRappen",
        NEW."totalRappen", NEW."dueAt", NEW."paymentReference", NEW."creditorSnapshot", NEW."debtorSnapshot", NEW."serviceDate", NEW."providerId")
       IS DISTINCT FROM
       (OLD."number", OLD."issuedAt", OLD."clinicId", OLD."patientId", OLD."billingType", OLD."subtotalRappen", OLD."vatRappen",
        OLD."totalRappen", OLD."dueAt", OLD."paymentReference", OLD."creditorSnapshot", OLD."debtorSnapshot", OLD."serviceDate", OLD."providerId")) THEN
    RAISE EXCEPTION 'Una factura emitida no se puede cambiar: se anula y se hace otra';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- M1: solo se borran borradores; nada se vacía con TRUNCATE.
CREATE FUNCTION invoice_delete_draft_only() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' THEN
    RAISE EXCEPTION 'Una factura emitida no se borra nunca: se anula y queda en el registro';
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_delete_draft_only BEFORE DELETE ON "Invoice" FOR EACH ROW EXECUTE FUNCTION invoice_delete_draft_only();

CREATE FUNCTION billing_no_truncate() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Las facturas, sus líneas y sus cobros no se pueden vaciar (%)', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_no_truncate BEFORE TRUNCATE ON "Invoice" FOR EACH STATEMENT EXECUTE FUNCTION billing_no_truncate();
CREATE TRIGGER invoice_line_no_truncate BEFORE TRUNCATE ON "InvoiceLine" FOR EACH STATEMENT EXECUTE FUNCTION billing_no_truncate();
CREATE TRIGGER payment_no_truncate BEFORE TRUNCATE ON "Payment" FOR EACH STATEMENT EXECUTE FUNCTION billing_no_truncate();

-- M2: una línea pertenece siempre a la misma factura y solo cambia mientras esa factura es borrador.
-- El estado se lee con FOR SHARE: si otra transacción está emitiendo (FOR UPDATE), esta espera y ve el resultado.
CREATE OR REPLACE FUNCTION invoice_line_frozen() RETURNS trigger AS $$
DECLARE st TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."invoiceId" IS DISTINCT FROM OLD."invoiceId" THEN
    RAISE EXCEPTION 'Una línea no se puede pasar a otra factura';
  END IF;
  SELECT "status" INTO st FROM "Invoice" WHERE "id" = (CASE WHEN TG_OP = 'DELETE' THEN OLD."invoiceId" ELSE NEW."invoiceId" END) FOR SHARE;
  IF TG_OP = 'DELETE' AND NOT FOUND THEN
    -- Borrado en cascada de un borrador (invoice_delete_draft_only ya impide borrar las demás).
    RETURN OLD;
  END IF;
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Las líneas de una factura emitida no se pueden cambiar';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW."unitPriceRappen" < 0 OR NEW."quantity" <= 0 THEN
    RAISE EXCEPTION 'Precio o cantidad no válidos';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- Cobros: solo en facturas emitidas, y después no se cambian ni se borran (la corrección irá por abono).
CREATE FUNCTION payment_immutable() RETURNS trigger AS $$
DECLARE st TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "status" INTO st FROM "Invoice" WHERE "id" = NEW."invoiceId" FOR SHARE;
    IF st IS DISTINCT FROM 'ISSUED' THEN
      RAISE EXCEPTION 'Solo se registran cobros de facturas emitidas y pendientes';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Un cobro registrado no se cambia ni se borra: se corrige con un abono';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER payment_immutable BEFORE INSERT OR UPDATE OR DELETE ON "Payment" FOR EACH ROW EXECUTE FUNCTION payment_immutable();
