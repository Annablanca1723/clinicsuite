-- AlterTable
ALTER TABLE "Patient" ADD COLUMN     "basicInsurance" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "billedAhvNumber" TEXT,
ADD COLUMN     "billedInsuranceNumber" TEXT,
ADD COLUMN     "billedInsurer" TEXT;

-- Fichas que ya tenían datos de seguro: se marcan para no perderlos (dirección debe revisarlas).
UPDATE "Patient" SET "basicInsurance" = true
  WHERE "ahvNumber" IS NOT NULL OR "insuranceNumber" IS NOT NULL OR "insurer" IS NOT NULL;

-- AVS, nº de asegurado y caja solo si se factura al seguro básico (art. 153c LAVS).
ALTER TABLE "Patient" ADD CONSTRAINT "Patient_insurance_only_if_basic" CHECK (
  "basicInsurance" OR ("ahvNumber" IS NULL AND "insuranceNumber" IS NULL AND "insurer" IS NULL)
);

-- La edición estética nunca factura al seguro básico.
CREATE OR REPLACE FUNCTION beauty_guard_patient() RETURNS trigger AS $$
BEGIN
  IF clinic_edition(NEW."clinicId") = 'BEAUTY' AND (NEW."basicInsurance" OR NEW."ahvNumber" IS NOT NULL OR NEW."insuranceNumber" IS NOT NULL
                                                  OR NEW."insurer" IS NOT NULL OR NEW."alerts" IS NOT NULL) THEN
    RAISE EXCEPTION 'La edición estética no guarda datos de salud ni de seguro (AVS, caja, alertas médicas)';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- Factura TARDOC: al emitirla debe llevar su copia de caja y AVS, y esa copia ya no cambia
-- (justificante contable, 10 años, art. 958f CO; aunque la ficha pierda la marca de seguro básico).
CREATE OR REPLACE FUNCTION invoice_billed_insurance() RETURNS trigger AS $$
BEGIN
  -- Una factura emitida no vuelve a borrador (así su copia no se puede cambiar por esa vía).
  IF TG_OP = 'UPDATE' AND OLD."status" <> 'DRAFT' AND NEW."status" = 'DRAFT' THEN
    RAISE EXCEPTION 'Una factura emitida no puede volver a borrador';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" <> 'DRAFT' AND (
       NEW."billedInsurer" IS DISTINCT FROM OLD."billedInsurer"
    OR NEW."billedInsuranceNumber" IS DISTINCT FROM OLD."billedInsuranceNumber"
    OR NEW."billedAhvNumber" IS DISTINCT FROM OLD."billedAhvNumber") THEN
    RAISE EXCEPTION 'Los datos de seguro de una factura emitida no se pueden cambiar';
  END IF;
  IF NEW."billingType" = 'TARDOC' AND NEW."status" <> 'DRAFT'
     AND (TG_OP = 'INSERT' OR OLD."status" = 'DRAFT')
     AND (NEW."billedInsurer" IS NULL OR NEW."billedAhvNumber" IS NULL) THEN
    RAISE EXCEPTION 'Una factura TARDOC se emite con su copia de caja y AVS';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_billed_insurance BEFORE INSERT OR UPDATE ON "Invoice" FOR EACH ROW EXECUTE FUNCTION invoice_billed_insurance();
