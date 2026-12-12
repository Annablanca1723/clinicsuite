-- AlterTable
ALTER TABLE "Patient" ADD COLUMN     "basicInsurance" BOOLEAN NOT NULL DEFAULT false;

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
