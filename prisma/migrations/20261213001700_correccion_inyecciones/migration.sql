-- Corrección de inyecciones mal anotadas (F14), según la decisión del especialista clínico
-- (revisiones/decision-f14-correccion-inyecciones.md). Nunca se borra ni se cambia nada: el original se anula
-- (InjectionVoid) y, si procede, se anota el registro bueno, que remite al original. Las reglas se comprueban
-- aquí además de en la aplicación.

-- C1: fecha real de la inyección (createdAt sigue siendo cuándo se anotó).
ALTER TABLE "InjectionRecord" ADD COLUMN "administeredAt" TIMESTAMP(3);
UPDATE "InjectionRecord" SET "administeredAt" = "createdAt";
ALTER TABLE "InjectionRecord" ALTER COLUMN "administeredAt" SET NOT NULL, ALTER COLUMN "administeredAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "InjectionRecord" ADD COLUMN "correctsId" TEXT,
  ADD COLUMN "wrongPatientOfId" TEXT,
  ADD COLUMN "expiredAtAdministration" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "InjectionRecord" ADD CONSTRAINT "InjectionRecord_one_kind_of_correction" CHECK ("correctsId" IS NULL OR "wrongPatientOfId" IS NULL);
ALTER TABLE "StockMovement" ADD COLUMN "reversedInjectionId" TEXT;

CREATE TABLE "InjectionVoid" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "injectionId" TEXT NOT NULL,
    "reasons" TEXT[],
    "detail" TEXT NOT NULL,
    "voidedById" TEXT NOT NULL,
    "replacementId" TEXT,
    "late" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InjectionVoid_pkey" PRIMARY KEY ("id"),
    -- C3: motivos de una lista cerrada; con registro bueno, uno o varios de los de anotación; sin él, uno solo.
    CONSTRAINT "InjectionVoid_reasons_valid" CHECK (
      cardinality("reasons") >= 1 AND (
        ("replacementId" IS NOT NULL AND "reasons" <@ ARRAY['LOTE_ERRONEO', 'ZONA_ERRONEA', 'CANTIDAD_ERRONEA']::text[])
        OR ("replacementId" IS NULL AND cardinality("reasons") = 1 AND "reasons" <@ ARRAY['NO_ADMINISTRADA', 'DUPLICADA', 'PACIENTE_EQUIVOCADA']::text[])))
);
CREATE UNIQUE INDEX "InjectionVoid_injectionId_key" ON "InjectionVoid"("injectionId");
CREATE UNIQUE INDEX "InjectionVoid_replacementId_key" ON "InjectionVoid"("replacementId");
CREATE INDEX "InjectionVoid_clinicId_createdAt_idx" ON "InjectionVoid"("clinicId", "createdAt");
CREATE UNIQUE INDEX "InjectionRecord_correctsId_key" ON "InjectionRecord"("correctsId");
CREATE UNIQUE INDEX "InjectionRecord_wrongPatientOfId_key" ON "InjectionRecord"("wrongPatientOfId");
CREATE UNIQUE INDEX "StockMovement_reversedInjectionId_key" ON "StockMovement"("reversedInjectionId");
ALTER TABLE "InjectionRecord" ADD CONSTRAINT "InjectionRecord_correctsId_fkey" FOREIGN KEY ("correctsId") REFERENCES "InjectionRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InjectionRecord" ADD CONSTRAINT "InjectionRecord_wrongPatientOfId_fkey" FOREIGN KEY ("wrongPatientOfId") REFERENCES "InjectionRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InjectionVoid" ADD CONSTRAINT "InjectionVoid_injectionId_fkey" FOREIGN KEY ("injectionId") REFERENCES "InjectionRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InjectionVoid" ADD CONSTRAINT "InjectionVoid_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InjectionVoid" ADD CONSTRAINT "InjectionVoid_replacementId_fkey" FOREIGN KEY ("replacementId") REFERENCES "InjectionRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_reversedInjectionId_fkey" FOREIGN KEY ("reversedInjectionId") REFERENCES "InjectionRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_reversal_kind" CHECK (("reversedInjectionId" IS NULL) = ("type" <> 'INJECTION_REVERSAL') AND ("type" <> 'INJECTION_REVERSAL' OR "quantity" > 0));

-- Inyecciones: inmutables; en el alta, el consentimiento se valora en la fecha de la inyección (C1, b, C9).
CREATE OR REPLACE FUNCTION public.injection_consent_check() RETURNS trigger AS $$
DECLARE c RECORD; lot RECORD; months INTEGER; t RECORD; at_ts TIMESTAMP; now_utc TIMESTAMP; is_fix BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una inyección registrada no se puede borrar';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW."id", NEW."patientId", NEW."practitionerId", NEW."lotId", NEW."zone", NEW."quantity", NEW."consentId", NEW."supervisingDoctorId", NEW."createdAt",
        NEW."administeredAt", NEW."correctsId", NEW."wrongPatientOfId", NEW."expiredAtAdministration")
       IS DISTINCT FROM (OLD."id", OLD."patientId", OLD."practitionerId", OLD."lotId", OLD."zone", OLD."quantity", OLD."consentId", OLD."supervisingDoctorId", OLD."createdAt",
        OLD."administeredAt", OLD."correctsId", OLD."wrongPatientOfId", OLD."expiredAtAdministration")
       OR (NEW."appointmentId" IS DISTINCT FROM OLD."appointmentId" AND NEW."appointmentId" IS NOT NULL) THEN
      RAISE EXCEPTION 'Una inyección registrada no se puede cambiar';
    END IF;
    RETURN NEW;
  END IF;

  now_utc := now() AT TIME ZONE 'UTC';
  at_ts := NEW."administeredAt";
  is_fix := NEW."correctsId" IS NOT NULL OR NEW."wrongPatientOfId" IS NOT NULL;
  IF at_ts > now_utc + interval '5 minutes' THEN
    RAISE EXCEPTION 'La fecha de la inyección no puede ser futura';
  END IF;
  -- Una inyección se anota en el momento: una fecha pasada solo vale en una corrección (no se puede atrasar
  -- para que encaje con un consentimiento antiguo).
  IF NOT is_fix AND at_ts < now_utc - interval '5 minutes' THEN
    RAISE EXCEPTION 'Una inyección se anota en el momento: solo una corrección lleva una fecha pasada';
  END IF;

  SELECT "productId", "expiresAt" INTO lot FROM public."Lot" WHERE "id" = NEW."lotId";
  NEW."expiredAtAdministration" := lot."expiresAt" < at_ts;
  IF NEW."expiredAtAdministration" AND NOT is_fix THEN
    RAISE EXCEPTION 'El lote está caducado';
  END IF;

  -- Médico responsable: en una corrección es el del original (lo comprueba el trigger diferido), aunque hoy ya
  -- no trabaje en la clínica.
  IF NOT is_fix AND NOT public.is_physician(NEW."practitionerId")
     AND (NEW."supervisingDoctorId" IS NULL OR NOT public.is_active_doctor_of_patient(NEW."supervisingDoctorId", NEW."patientId")) THEN
    RAISE EXCEPTION 'Falta el médico responsable de la inyección';
  END IF;

  IF NEW."consentId" IS NULL THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: falta el consentimiento'; END IF;
  -- FOR SHARE: si alguien está revocando este consentimiento a la vez, se espera a que termine y se lee el estado final.
  SELECT * INTO c FROM public."Consent" WHERE "id" = NEW."consentId" FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: no existe'; END IF;
  IF c."patientId" <> NEW."patientId" THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: es de otra paciente'; END IF;
  -- Todo se valora en la fecha de la inyección: si después se revocó o caducó, el acto estaba consentido.
  IF c."revokedAt" IS NOT NULL AND c."revokedAt" <= at_ts THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: está revocado'; END IF;
  IF c."signatureData" IS NULL THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: sin firma'; END IF;
  IF lot."productId" IS NULL OR NOT (lot."productId" = ANY (c."productIds")) THEN
    RAISE EXCEPTION 'Consentimiento no válido para esta inyección: no cubre este producto';
  END IF;
  SELECT tp."kind", tp."familyId", tp."version" INTO t FROM public."ConsentTemplate" tp WHERE tp."id" = c."templateId";
  IF t."kind" <> 'TREATMENT' THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: no es de tratamiento'; END IF;
  IF EXISTS (SELECT 1 FROM public."ConsentTemplate" n WHERE n."familyId" = t."familyId" AND n."version" > c."templateVersion" AND n."materialChange"
             AND (NOT is_fix OR n."createdAt" <= at_ts)) THEN
    RAISE EXCEPTION 'Consentimiento no válido para esta inyección: hay una versión nueva de la plantilla que pide firmar otra vez';
  END IF;
  SELECT cl."consentValidityMonths" INTO months FROM public."Patient" p JOIN public."Clinic" cl ON cl."id" = p."clinicId" WHERE p."id" = NEW."patientId";
  IF c."signedAt" > at_ts + interval '5 minutes' OR c."signedAt" + make_interval(months => months) < at_ts THEN
    RAISE EXCEPTION 'Consentimiento no válido para esta inyección: caducado';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- C2: al confirmar, el registro bueno tiene su anulación y copia lo que no se corrige.
CREATE FUNCTION public.injection_correction_check() RETURNS trigger AS $$
DECLARE o RECORD; v RECORD;
BEGIN
  IF NEW."correctsId" IS NOT NULL THEN
    SELECT * INTO o FROM public."InjectionRecord" WHERE "id" = NEW."correctsId";
    SELECT * INTO v FROM public."InjectionVoid" WHERE "injectionId" = NEW."correctsId";
    IF NOT FOUND OR v."replacementId" IS DISTINCT FROM NEW."id" THEN
      RAISE EXCEPTION 'Una corrección necesita la anulación del original que remita a ella';
    END IF;
    IF (NEW."patientId", NEW."practitionerId", NEW."supervisingDoctorId", NEW."appointmentId", NEW."consentId", NEW."administeredAt")
       IS DISTINCT FROM (o."patientId", o."practitionerId", o."supervisingDoctorId", o."appointmentId", o."consentId", o."administeredAt") THEN
      RAISE EXCEPTION 'Una corrección conserva la paciente, quien inyectó, el médico responsable, la cita, el consentimiento y la fecha';
    END IF;
  END IF;
  IF NEW."wrongPatientOfId" IS NOT NULL THEN
    SELECT i.*, p."clinicId" AS clinic INTO o FROM public."InjectionRecord" i JOIN public."Patient" p ON p."id" = i."patientId" WHERE i."id" = NEW."wrongPatientOfId";
    SELECT * INTO v FROM public."InjectionVoid" WHERE "injectionId" = NEW."wrongPatientOfId";
    IF NOT FOUND OR v."replacementId" IS NOT NULL OR NOT ('PACIENTE_EQUIVOCADA' = ANY (v."reasons")) THEN
      RAISE EXCEPTION 'Solo se pasa a otra paciente una inyección anulada por «paciente equivocada»';
    END IF;
    IF NEW."patientId" = o."patientId" OR NOT EXISTS (SELECT 1 FROM public."Patient" WHERE "id" = NEW."patientId" AND "clinicId" = o.clinic) THEN
      RAISE EXCEPTION 'La paciente correcta tiene que ser otra de la misma clínica';
    END IF;
    IF (NEW."practitionerId", NEW."supervisingDoctorId", NEW."administeredAt", NEW."lotId", NEW."quantity")
       IS DISTINCT FROM (o."practitionerId", o."supervisingDoctorId", o."administeredAt", o."lotId", o."quantity") THEN
      RAISE EXCEPTION 'En la paciente correcta se anota la misma inyección (quién, médico responsable, fecha, lote y cantidad)';
    END IF;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER injection_correction_check AFTER INSERT ON "InjectionRecord" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW."correctsId" IS NOT NULL OR NEW."wrongPatientOfId" IS NOT NULL)
  EXECUTE FUNCTION public.injection_correction_check();

-- C9: anulación inmutable, fecha de la base, misma clínica y quién puede.
CREATE FUNCTION public.injection_void_check() RETURNS trigger AS $$
DECLARE inj RECORD; u RECORD; doc BOOLEAN; rep RECORD;
BEGIN
  NEW."createdAt" := now() AT TIME ZONE 'UTC';
  SELECT i.*, p."clinicId" AS clinic INTO inj
    FROM public."InjectionRecord" i JOIN public."Patient" p ON p."id" = i."patientId" WHERE i."id" = NEW."injectionId" FOR UPDATE OF i;
  IF NOT FOUND OR inj.clinic IS DISTINCT FROM NEW."clinicId" THEN
    RAISE EXCEPTION 'La inyección anulada tiene que ser de la misma clínica';
  END IF;
  SELECT * INTO u FROM public."User" WHERE "id" = NEW."voidedById";
  IF NOT FOUND OR u."clinicId" <> NEW."clinicId" OR NOT u."active" THEN
    RAISE EXCEPTION 'Quien corrige tiene que ser una cuenta activa de la misma clínica';
  END IF;
  doc := public.is_physician_of_clinic(NEW."voidedById", NEW."clinicId");
  NEW."late" := NEW."createdAt" - inj."administeredAt" > interval '7 days';
  IF NEW."replacementId" IS NULL THEN
    -- (d) Anular sin registro bueno: lo más peligroso para la trazabilidad. Solo un médico comprobado.
    IF NOT doc THEN RAISE EXCEPTION 'Anular una inyección sin registro bueno solo lo puede hacer un médico'; END IF;
  ELSE
    SELECT * INTO rep FROM public."InjectionRecord" WHERE "id" = NEW."replacementId";
    IF NOT FOUND OR rep."correctsId" IS DISTINCT FROM NEW."injectionId" THEN
      RAISE EXCEPTION 'El registro bueno tiene que remitir a la inyección que corrige';
    END IF;
    -- (a) Hasta 7 días: quien la registró (si sigue activo y puede inyectar) o un médico. Después, solo un médico.
    IF NOT doc AND (NEW."late" OR NEW."voidedById" <> inj."practitionerId" OR u."role" NOT IN ('DOCTOR', 'NURSE', 'OWNER')) THEN
      RAISE EXCEPTION 'Pasados 7 días, o si no la registraste tú, solo la corrige un médico';
    END IF;
    -- C4: lote ya caducado el día de la inyección: se documenta lo real, pero solo un médico.
    IF rep."expiredAtAdministration" AND NOT doc THEN
      RAISE EXCEPTION 'Con un lote caducado el día de la inyección, solo corrige un médico';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER injection_void_check BEFORE INSERT ON "InjectionVoid" FOR EACH ROW EXECUTE FUNCTION public.injection_void_check();

CREATE FUNCTION public.injection_void_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Una anulación de inyección no se cambia ni se borra';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER injection_void_immutable BEFORE UPDATE OR DELETE ON "InjectionVoid" FOR EACH ROW EXECUTE FUNCTION public.injection_void_immutable();
CREATE TRIGGER injection_void_no_truncate BEFORE TRUNCATE ON "InjectionVoid" FOR EACH STATEMENT EXECUTE FUNCTION public.clinical_no_truncate();

-- La edición estética no tiene inyecciones: tampoco anulaciones.
CREATE TRIGGER beauty_no_injection_void BEFORE INSERT ON "InjectionVoid" FOR EACH ROW
  EXECUTE FUNCTION public.medical_only_by_clinic();
