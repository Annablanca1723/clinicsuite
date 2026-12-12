-- CreateEnum
CREATE TYPE "Edition" AS ENUM ('MEDICAL', 'BEAUTY');

-- AlterTable
ALTER TABLE "Clinic" ADD COLUMN     "edition" "Edition" NOT NULL DEFAULT 'MEDICAL';


-- ============================================================================================
-- Edición BEAUTY (institutos de estética y peluquerías): la base de datos impide guardar datos
-- de salud, aunque la aplicación tuviera un fallo. Es la garantía de que esa edición no necesita
-- el régimen de secreto médico ni la conservación de 20 años.
-- ============================================================================================

CREATE OR REPLACE FUNCTION clinic_edition(cid TEXT) RETURNS "Edition" AS $$
  SELECT "edition" FROM "Clinic" WHERE "id" = cid
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION patient_edition(pid TEXT) RETURNS "Edition" AS $$
  SELECT c."edition" FROM "Patient" p JOIN "Clinic" c ON c."id" = p."clinicId" WHERE p."id" = pid
$$ LANGUAGE sql STABLE;

-- Tablas que solo existen en la edición médica (datos de salud).
CREATE OR REPLACE FUNCTION medical_only_by_patient() RETURNS trigger AS $$
BEGIN
  IF patient_edition(NEW."patientId") = 'BEAUTY' THEN
    RAISE EXCEPTION 'La edición estética no guarda datos de salud (%)', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER beauty_no_clinical_note BEFORE INSERT OR UPDATE ON "ClinicalNote" FOR EACH ROW EXECUTE FUNCTION medical_only_by_patient();
CREATE TRIGGER beauty_no_injection BEFORE INSERT OR UPDATE ON "InjectionRecord" FOR EACH ROW EXECUTE FUNCTION medical_only_by_patient();
CREATE TRIGGER beauty_no_photo BEFORE INSERT OR UPDATE ON "ClinicalPhoto" FOR EACH ROW EXECUTE FUNCTION medical_only_by_patient();
CREATE TRIGGER beauty_no_anamnesis BEFORE INSERT OR UPDATE ON "Anamnesis" FOR EACH ROW EXECUTE FUNCTION medical_only_by_patient();
CREATE TRIGGER beauty_no_consent BEFORE INSERT OR UPDATE ON "Consent" FOR EACH ROW EXECUTE FUNCTION medical_only_by_patient();
CREATE TRIGGER beauty_no_hold BEFORE INSERT OR UPDATE ON "ClinicalHold" FOR EACH ROW EXECUTE FUNCTION medical_only_by_patient();

CREATE OR REPLACE FUNCTION medical_only_by_clinic() RETURNS trigger AS $$
BEGIN
  IF clinic_edition(NEW."clinicId") = 'BEAUTY' THEN
    RAISE EXCEPTION 'La edición estética no guarda datos de salud (%)', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER beauty_no_consent_template BEFORE INSERT OR UPDATE ON "ConsentTemplate" FOR EACH ROW EXECUTE FUNCTION medical_only_by_clinic();

-- Columnas médicas en tablas compartidas (una función por tabla: plpgsql no admite NEW."x" si la tabla no tiene x).
CREATE OR REPLACE FUNCTION beauty_guard_patient() RETURNS trigger AS $$
BEGIN
  IF clinic_edition(NEW."clinicId") = 'BEAUTY' AND (NEW."ahvNumber" IS NOT NULL OR NEW."insuranceNumber" IS NOT NULL
                                                  OR NEW."insurer" IS NOT NULL OR NEW."alerts" IS NOT NULL) THEN
    RAISE EXCEPTION 'La edición estética no guarda datos de salud ni de seguro (AVS, caja, alertas médicas)';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION beauty_guard_billing_type() RETURNS trigger AS $$
BEGIN
  IF clinic_edition(NEW."clinicId") = 'BEAUTY' AND NEW."billingType" = 'TARDOC' THEN
    RAISE EXCEPTION 'La edición estética no factura por TARDOC';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION beauty_guard_product() RETURNS trigger AS $$
BEGIN
  IF clinic_edition(NEW."clinicId") = 'BEAUTY' AND NEW."isInjectable" THEN
    RAISE EXCEPTION 'La edición estética no gestiona inyectables';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION beauty_guard_user() RETURNS trigger AS $$
BEGIN
  IF clinic_edition(NEW."clinicId") = 'BEAUTY' AND NEW."role" IN ('DOCTOR', 'NURSE') THEN
    RAISE EXCEPTION 'La edición estética no tiene médicos ni enfermería';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER beauty_guard_patient BEFORE INSERT OR UPDATE ON "Patient" FOR EACH ROW EXECUTE FUNCTION beauty_guard_patient();
CREATE TRIGGER beauty_guard_service BEFORE INSERT OR UPDATE ON "Service" FOR EACH ROW EXECUTE FUNCTION beauty_guard_billing_type();
CREATE TRIGGER beauty_guard_invoice BEFORE INSERT OR UPDATE ON "Invoice" FOR EACH ROW EXECUTE FUNCTION beauty_guard_billing_type();
CREATE TRIGGER beauty_guard_product BEFORE INSERT OR UPDATE ON "Product" FOR EACH ROW EXECUTE FUNCTION beauty_guard_product();
CREATE TRIGGER beauty_guard_user BEFORE INSERT OR UPDATE ON "User" FOR EACH ROW EXECUTE FUNCTION beauty_guard_user();

-- Cambio de edición: de estética a médica se puede (ampliar). De médica a estética, nunca: los datos de
-- salud ya guardados quedarían fuera del régimen que les corresponde.
CREATE OR REPLACE FUNCTION clinic_edition_change() RETURNS trigger AS $$
BEGIN
  IF OLD."edition" = 'MEDICAL' AND NEW."edition" = 'BEAUTY' THEN
    RAISE EXCEPTION 'Una clínica médica no puede pasar a la edición estética';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER clinic_edition_no_downgrade BEFORE UPDATE OF "edition" ON "Clinic" FOR EACH ROW EXECUTE FUNCTION clinic_edition_change();

-- Conservación: la médica, mínimo 20 años (art. 128a CO); la estética, 10 (libros y facturas, art. 958f CO).
ALTER TABLE "Clinic" DROP CONSTRAINT "Clinic_retentionYears_min20";
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_retentionYears_min" CHECK (
  "retentionYears" >= CASE WHEN "edition" = 'BEAUTY' THEN 10 ELSE 20 END
);
