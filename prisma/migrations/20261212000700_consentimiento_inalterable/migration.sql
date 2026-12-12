-- Revisión clínica de la PR 11 (C1–C3 y validez). La aplicación comprueba lo mismo; la base lo garantiza.

-- Validez del consentimiento: configurable por clínica, 12 meses por defecto.
ALTER TABLE "Clinic" ADD COLUMN "consentValidityMonths" INTEGER NOT NULL DEFAULT 12;
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_consent_validity" CHECK ("consentValidityMonths" BETWEEN 1 AND 60);

-- Plantillas por familias de versiones. Una versión nueva con «cambio importante» obliga a firmar otra vez.
ALTER TABLE "ConsentTemplate" ADD COLUMN "familyId" TEXT, ADD COLUMN "materialChange" BOOLEAN NOT NULL DEFAULT true;
UPDATE "ConsentTemplate" SET "familyId" = "id";
CREATE UNIQUE INDEX "ConsentTemplate_familyId_version_key" ON "ConsentTemplate"("familyId", "version");

CREATE FUNCTION consent_template_insert() RETURNS trigger AS $$
DECLARE fam RECORD;
BEGIN
  IF NEW."familyId" IS NULL OR NEW."familyId" = NEW."id" THEN
    NEW."familyId" := NEW."id";
    RETURN NEW;
  END IF;
  SELECT "clinicId", "kind", max("version") OVER () AS maxv INTO fam FROM "ConsentTemplate" WHERE "familyId" = NEW."familyId" LIMIT 1;
  IF NOT FOUND OR fam."clinicId" <> NEW."clinicId" OR fam."kind" <> NEW."kind" THEN
    RAISE EXCEPTION 'La versión nueva tiene que ser de la misma plantilla y clínica';
  END IF;
  IF NEW."version" <= fam.maxv THEN
    RAISE EXCEPTION 'La versión nueva tiene que ser mayor que la última (v%)', fam.maxv;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER consent_template_insert BEFORE INSERT ON "ConsentTemplate" FOR EACH ROW EXECUTE FUNCTION consent_template_insert();

-- C2(b): una plantilla con firmas no cambia (solo se puede desactivar). Para cambiarla se crea una versión nueva.
CREATE FUNCTION consent_template_frozen() RETURNS trigger AS $$
BEGIN
  IF (NEW."id", NEW."clinicId", NEW."kind", NEW."productIds", NEW."title", NEW."body", NEW."version", NEW."familyId", NEW."materialChange")
     IS DISTINCT FROM (OLD."id", OLD."clinicId", OLD."kind", OLD."productIds", OLD."title", OLD."body", OLD."version", OLD."familyId", OLD."materialChange")
     AND EXISTS (SELECT 1 FROM "Consent" WHERE "templateId" = OLD."id") THEN
    RAISE EXCEPTION 'Esta plantilla ya tiene firmas: crea una versión nueva en vez de cambiarla';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER consent_template_frozen BEFORE UPDATE ON "ConsentTemplate" FOR EACH ROW EXECUTE FUNCTION consent_template_frozen();

-- C2(a) y C1: el consentimiento guarda lo que cubría al firmarse y una huella de la prueba completa.
ALTER TABLE "Consent" ADD COLUMN "productIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "templateVersion" INTEGER,
  ADD COLUMN "proofSha256" TEXT;
UPDATE "Consent" c SET "productIds" = t."productIds", "templateVersion" = t."version" FROM "ConsentTemplate" t WHERE t."id" = c."templateId";

-- Al firmar, la copia la hace la base desde la plantilla: no depende de lo que mande la aplicación.
CREATE FUNCTION consent_insert() RETURNS trigger AS $$
DECLARE t RECORD;
BEGIN
  SELECT tp."productIds", tp."version", tp."clinicId" INTO t FROM "ConsentTemplate" tp WHERE tp."id" = NEW."templateId";
  IF NOT FOUND OR t."clinicId" <> (SELECT "clinicId" FROM "Patient" WHERE "id" = NEW."patientId") THEN
    RAISE EXCEPTION 'La plantilla no es de la clínica de la paciente';
  END IF;
  NEW."productIds" := t."productIds";
  NEW."templateVersion" := t."version";
  NEW."revokedAt" := NULL;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER consent_insert BEFORE INSERT ON "Consent" FOR EACH ROW EXECUTE FUNCTION consent_insert();

-- C1: un consentimiento firmado no se borra ni se cambia. Solo se puede revocar, una vez, y no se reactiva.
CREATE FUNCTION consent_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un consentimiento firmado no se puede borrar';
  END IF;
  IF (NEW."id", NEW."patientId", NEW."templateId", NEW."textSnapshot", NEW."textSha256", NEW."signedByName", NEW."signatureData",
      NEW."signedAt", NEW."witnessUserId", NEW."productIds", NEW."templateVersion", NEW."proofSha256")
     IS DISTINCT FROM (OLD."id", OLD."patientId", OLD."templateId", OLD."textSnapshot", OLD."textSha256", OLD."signedByName", OLD."signatureData",
      OLD."signedAt", OLD."witnessUserId", OLD."productIds", OLD."templateVersion", OLD."proofSha256") THEN
    RAISE EXCEPTION 'Un consentimiento firmado no se puede modificar';
  END IF;
  IF OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" THEN
    RAISE EXCEPTION 'Un consentimiento revocado no se puede reactivar ni cambiar';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER consent_immutable BEFORE UPDATE OR DELETE ON "Consent" FOR EACH ROW EXECUTE FUNCTION consent_immutable();

-- C3: cada inyección nueva queda unida al consentimiento en el que se basa.
ALTER TABLE "InjectionRecord" ADD COLUMN "consentId" TEXT;
ALTER TABLE "InjectionRecord" ADD CONSTRAINT "InjectionRecord_consentId_fkey" FOREIGN KEY ("consentId") REFERENCES "Consent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InjectionRecord" ADD CONSTRAINT "InjectionRecord_consent_required" CHECK ("consentId" IS NOT NULL) NOT VALID;
CREATE INDEX "InjectionRecord_consentId_idx" ON "InjectionRecord"("consentId");

CREATE FUNCTION injection_consent_check() RETURNS trigger AS $$
DECLARE c RECORD; product TEXT; months INTEGER; t RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW."consentId", NEW."patientId", NEW."lotId") IS DISTINCT FROM (OLD."consentId", OLD."patientId", OLD."lotId") THEN
      RAISE EXCEPTION 'No se puede cambiar la paciente, el lote ni el consentimiento de una inyección';
    END IF;
    RETURN NEW;
  END IF;
  -- FOR SHARE: si alguien está revocando este consentimiento a la vez, se espera a que termine y se lee el estado final.
  -- Mientras esta inyección no se confirme, nadie puede revocarlo; si la revocación llega antes, la inyección se rechaza.
  IF NEW."consentId" IS NULL THEN RAISE EXCEPTION 'Consentimiento no válido para esta inyección: falta el consentimiento'; END IF;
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
  IF c."signedAt" + make_interval(months => months) < now() THEN
    RAISE EXCEPTION 'Consentimiento no válido para esta inyección: caducado';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER injection_consent_check BEFORE INSERT OR UPDATE ON "InjectionRecord" FOR EACH ROW EXECUTE FUNCTION injection_consent_check();
