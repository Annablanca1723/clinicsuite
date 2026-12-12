-- Segunda revisión clínica de la PR 11 (N1–N5, M1, B5).

-- M1: en un consentimiento de tratamiento consta qué médico informó a la paciente (aunque lo recoja recepción).
ALTER TABLE "Consent" ADD COLUMN "informedById" TEXT;
ALTER TABLE "Consent" ADD CONSTRAINT "Consent_informedById_fkey" FOREIGN KEY ("informedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- B5: si inyecta alguien que no es médico (enfermería por delegación), consta el médico responsable.
ALTER TABLE "InjectionRecord" ADD COLUMN "supervisingDoctorId" TEXT;
ALTER TABLE "InjectionRecord" ADD CONSTRAINT "InjectionRecord_supervisingDoctorId_fkey" FOREIGN KEY ("supervisingDoctorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ¿Es `userId` un médico activo de la clínica de la paciente?
CREATE FUNCTION is_active_doctor_of_patient(user_id TEXT, patient_id TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM "User" u JOIN "Patient" p ON p."clinicId" = u."clinicId"
    WHERE u."id" = user_id AND p."id" = patient_id AND u."role" = 'DOCTOR' AND u."active"
  );
$$ LANGUAGE sql STABLE;

-- N1 + N5 en la base + M1: al firmar, la base fija texto y huella desde la plantilla, rechaza fechas futuras
-- y exige el médico que informó en los consentimientos de tratamiento.
CREATE OR REPLACE FUNCTION consent_insert() RETURNS trigger AS $$
DECLARE t RECORD;
BEGIN
  SELECT tp.* INTO t FROM "ConsentTemplate" tp WHERE tp."id" = NEW."templateId";
  IF NOT FOUND OR t."clinicId" <> (SELECT "clinicId" FROM "Patient" WHERE "id" = NEW."patientId") THEN
    RAISE EXCEPTION 'La plantilla no es de la clínica de la paciente';
  END IF;
  IF NEW."signedAt" IS NULL OR NEW."signedAt" > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'La fecha de firma no puede ser futura';
  END IF;
  IF t."kind" = 'TREATMENT' AND (NEW."informedById" IS NULL OR NOT is_active_doctor_of_patient(NEW."informedById", NEW."patientId")) THEN
    RAISE EXCEPTION 'Falta el médico que ha informado a la paciente';
  END IF;
  -- Lo firmado es exactamente el texto de la plantilla (mismo formato que consentText() en la aplicación).
  NEW."textSnapshot" := t."title" || ' (v' || t."version" || ')' || E'\n\n' || t."body";
  NEW."textSha256" := encode(sha256(convert_to(NEW."textSnapshot", 'UTF8')), 'hex');
  NEW."productIds" := t."productIds";
  NEW."templateVersion" := t."version";
  NEW."revokedAt" := NULL;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION consent_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un consentimiento firmado no se puede borrar';
  END IF;
  IF (NEW."id", NEW."patientId", NEW."templateId", NEW."textSnapshot", NEW."textSha256", NEW."signedByName", NEW."signatureData",
      NEW."signedAt", NEW."witnessUserId", NEW."productIds", NEW."templateVersion", NEW."proofSha256", NEW."informedById")
     IS DISTINCT FROM (OLD."id", OLD."patientId", OLD."templateId", OLD."textSnapshot", OLD."textSha256", OLD."signedByName", OLD."signatureData",
      OLD."signedAt", OLD."witnessUserId", OLD."productIds", OLD."templateVersion", OLD."proofSha256", OLD."informedById") THEN
    RAISE EXCEPTION 'Un consentimiento firmado no se puede modificar';
  END IF;
  IF OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" THEN
    RAISE EXCEPTION 'Un consentimiento revocado no se puede reactivar ni cambiar';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- N2: identidad de la versión (familia, número, «cambio importante», tipo, clínica) fija siempre;
-- el contenido, fijo en cuanto hay firmas; una plantilla no se borra nunca (solo se desactiva).
CREATE OR REPLACE FUNCTION consent_template_frozen() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una plantilla de consentimiento no se puede borrar: desactívala';
  END IF;
  IF (NEW."id", NEW."clinicId", NEW."kind", NEW."version", NEW."familyId", NEW."materialChange")
     IS DISTINCT FROM (OLD."id", OLD."clinicId", OLD."kind", OLD."version", OLD."familyId", OLD."materialChange") THEN
    RAISE EXCEPTION 'La versión, la familia y el «cambio importante» de una plantilla no se pueden cambiar';
  END IF;
  IF (NEW."productIds", NEW."title", NEW."body") IS DISTINCT FROM (OLD."productIds", OLD."title", OLD."body")
     AND EXISTS (SELECT 1 FROM "Consent" WHERE "templateId" = OLD."id") THEN
    RAISE EXCEPTION 'Esta plantilla ya tiene firmas: crea una versión nueva en vez de cambiarla';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER consent_template_frozen ON "ConsentTemplate";
CREATE TRIGGER consent_template_frozen BEFORE UPDATE OR DELETE ON "ConsentTemplate" FOR EACH ROW EXECUTE FUNCTION consent_template_frozen();

-- N3 + B5: una inyección registrada no se cambia ni se borra (deber de documentar, retirada de lotes).
-- Única excepción: si se borra la cita, el enlace a la cita pasa a NULL (FK ON DELETE SET NULL).
-- Las correcciones llegarán como registros nuevos con motivo (F14).
CREATE OR REPLACE FUNCTION injection_consent_check() RETURNS trigger AS $$
DECLARE c RECORD; product TEXT; months INTEGER; t RECORD; prole TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una inyección registrada no se puede borrar';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW."id", NEW."patientId", NEW."practitionerId", NEW."lotId", NEW."zone", NEW."quantity", NEW."consentId", NEW."supervisingDoctorId", NEW."createdAt")
       IS DISTINCT FROM (OLD."id", OLD."patientId", OLD."practitionerId", OLD."lotId", OLD."zone", OLD."quantity", OLD."consentId", OLD."supervisingDoctorId", OLD."createdAt")
       OR (NEW."appointmentId" IS DISTINCT FROM OLD."appointmentId" AND NEW."appointmentId" IS NOT NULL) THEN
      RAISE EXCEPTION 'Una inyección registrada no se puede cambiar';
    END IF;
    RETURN NEW;
  END IF;
  SELECT "role" INTO prole FROM "User" WHERE "id" = NEW."practitionerId";
  IF prole IS DISTINCT FROM 'DOCTOR' AND (NEW."supervisingDoctorId" IS NULL OR NOT is_active_doctor_of_patient(NEW."supervisingDoctorId", NEW."patientId")) THEN
    RAISE EXCEPTION 'Falta el médico responsable de la inyección';
  END IF;
  IF NEW."consentId" IS NULL THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: falta el consentimiento'; END IF;
  -- FOR SHARE: si alguien está revocando este consentimiento a la vez, se espera a que termine y se lee el estado final.
  SELECT * INTO c FROM "Consent" WHERE "id" = NEW."consentId" FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: no existe'; END IF;
  IF c."patientId" <> NEW."patientId" THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: es de otra paciente'; END IF;
  IF c."revokedAt" IS NOT NULL THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: está revocado'; END IF;
  IF c."signatureData" IS NULL THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: sin firma'; END IF;
  SELECT "productId" INTO product FROM "Lot" WHERE "id" = NEW."lotId";
  IF product IS NULL OR NOT (product = ANY (c."productIds")) THEN
    RAISE EXCEPTION 'Consentimiento no válido para esta inyección: no cubre este producto';
  END IF;
  SELECT tp."kind", tp."familyId", tp."version" INTO t FROM "ConsentTemplate" tp WHERE tp."id" = c."templateId";
  IF t."kind" <> 'TREATMENT' THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: no es de tratamiento'; END IF;
  IF EXISTS (SELECT 1 FROM "ConsentTemplate" n WHERE n."familyId" = t."familyId" AND n."version" > c."templateVersion" AND n."materialChange") THEN
    RAISE EXCEPTION 'Consentimiento no válido para esta inyección: hay una versión nueva de la plantilla que pide firmar otra vez';
  END IF;
  SELECT cl."consentValidityMonths" INTO months FROM "Patient" p JOIN "Clinic" cl ON cl."id" = p."clinicId" WHERE p."id" = NEW."patientId";
  IF c."signedAt" > now() + interval '5 minutes' OR c."signedAt" + make_interval(months => months) < now() THEN
    RAISE EXCEPTION 'Consentimiento no válido para esta inyección: caducado';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER injection_consent_check ON "InjectionRecord";
CREATE TRIGGER injection_consent_check BEFORE INSERT OR UPDATE OR DELETE ON "InjectionRecord" FOR EACH ROW EXECUTE FUNCTION injection_consent_check();

-- N4: TRUNCATE no dispara los triggers de fila: se bloquea aparte en las tablas que son prueba clínica.
CREATE FUNCTION clinical_no_truncate() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'La tabla % es documentación clínica y no se puede vaciar', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER consent_no_truncate BEFORE TRUNCATE ON "Consent" FOR EACH STATEMENT EXECUTE FUNCTION clinical_no_truncate();
CREATE TRIGGER consent_template_no_truncate BEFORE TRUNCATE ON "ConsentTemplate" FOR EACH STATEMENT EXECUTE FUNCTION clinical_no_truncate();
CREATE TRIGGER injection_no_truncate BEFORE TRUNCATE ON "InjectionRecord" FOR EACH STATEMENT EXECUTE FUNCTION clinical_no_truncate();
CREATE TRIGGER clinical_note_no_truncate BEFORE TRUNCATE ON "ClinicalNote" FOR EACH STATEMENT EXECUTE FUNCTION clinical_no_truncate();
