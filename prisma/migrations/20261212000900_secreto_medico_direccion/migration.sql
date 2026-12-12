-- Secreto médico (revisión PR 4): dirección (OWNER) solo cuenta como médico si es profesional sanitario
-- registrado (tiene GLN). Misma regla que isPhysician() en src/lib/rbac.ts y PHYSICIAN en src/lib/users.ts.

CREATE FUNCTION is_physician(user_id TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM "User" u
    WHERE u."id" = user_id AND (u."role" = 'DOCTOR' OR (u."role" = 'OWNER' AND u."gln" IS NOT NULL))
  );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION is_active_doctor_of_patient(user_id TEXT, patient_id TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM "User" u JOIN "Patient" p ON p."clinicId" = u."clinicId"
    WHERE u."id" = user_id AND p."id" = patient_id AND u."active"
      AND (u."role" = 'DOCTOR' OR (u."role" = 'OWNER' AND u."gln" IS NOT NULL))
  );
$$ LANGUAGE sql STABLE;

-- Quien inyecta sin ser médico (enfermería, o dirección sin GLN) necesita un médico responsable.
CREATE OR REPLACE FUNCTION injection_consent_check() RETURNS trigger AS $$
DECLARE c RECORD; product TEXT; months INTEGER; t RECORD;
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
  IF NOT is_physician(NEW."practitionerId") AND (NEW."supervisingDoctorId" IS NULL OR NOT is_active_doctor_of_patient(NEW."supervisingDoctorId", NEW."patientId")) THEN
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
