-- Secreto médico (revisión PR 28, G1-G2): un GLN de 13 cifras con el dígito de control bien calculado NO
-- demuestra que alguien sea médico, y en ClinicSuite el GLN de dirección abre la historia clínica.
-- Desde ahora, «médico» = rol DOCTOR, o dirección con GLN, Y el GLN comprobado en MedReg por operaciones
-- (glnVerifiedAt, válido 365 días: hay que repetirlo cada año). Sin comprobar, la cuenta funciona pero no ve
-- datos de salud (como dirección sin GLN).
-- Misma regla que isPhysician()/physicianFlag() en src/lib/rbac.ts.

ALTER TABLE "User" ADD COLUMN "glnVerifiedAt" TIMESTAMP(3), ADD COLUMN "glnVerifiedBy" TEXT;

-- Dígito de control GS1 (pesos 3/1 desde la derecha). Igual que gs1CheckDigitOk() en src/lib/gs1.ts.
CREATE FUNCTION public.cs_gs1_ok(digits TEXT) RETURNS BOOLEAN AS $$
  SELECT digits ~ '^[0-9]{8,18}$' AND (
    (10 - (SELECT sum(substr(digits, length(digits) - i, 1)::int * CASE WHEN i % 2 = 1 THEN 3 ELSE 1 END)
           FROM generate_series(1, length(digits) - 1) AS i) % 10) % 10
  ) = right(digits, 1)::int;
$$ LANGUAGE sql IMMUTABLE;

-- Antes de las restricciones: si hay usuarios que no cumplen, la migración se para y dice cuáles (con NOT VALID,
-- cualquier UPDATE de esas filas, p. ej. al iniciar sesión, fallaría). Hay que corregirlos a mano y volver a migrar.
DO $$
DECLARE bad TEXT;
BEGIN
  SELECT string_agg("email" || ' (' || "role" || ', GLN ' || coalesce("gln", '—') || ')', ', ') INTO bad
  FROM "User"
  WHERE ("gln" IS NOT NULL AND NOT ("gln" ~ '^760[0-9]{10}$' AND public.cs_gs1_ok("gln")))
     OR ("role" = 'DOCTOR' AND "gln" IS NULL);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Usuarios con GLN no válido o médicos sin GLN: %. Corrígelos (docs/DESPLIEGUE.md, «GLN») y vuelve a migrar', bad;
  END IF;
END $$;

ALTER TABLE "User" ADD CONSTRAINT "User_gln_valid" CHECK ("gln" IS NULL OR ("gln" ~ '^760[0-9]{10}$' AND public.cs_gs1_ok("gln")));
ALTER TABLE "User" ADD CONSTRAINT "User_doctor_has_gln" CHECK ("role" <> 'DOCTOR' OR "gln" IS NOT NULL);
ALTER TABLE "User" ADD CONSTRAINT "User_gln_verified_needs_gln" CHECK ("glnVerifiedAt" IS NULL OR "gln" IS NOT NULL);

-- Cambiar el GLN anula la comprobación (salvo que se compruebe en la misma orden: script de operaciones).
CREATE FUNCTION public.user_gln_change_resets_verification() RETURNS trigger AS $$
BEGIN
  IF NEW."gln" IS DISTINCT FROM OLD."gln" AND NEW."glnVerifiedAt" IS NOT DISTINCT FROM OLD."glnVerifiedAt" THEN
    NEW."glnVerifiedAt" := NULL;
    NEW."glnVerifiedBy" := NULL;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER user_gln_change_resets_verification BEFORE UPDATE OF "gln" ON "User"
  FOR EACH ROW EXECUTE FUNCTION public.user_gln_change_resets_verification();

-- «Médico» en la base: con GLN comprobado. Las funciones que ya llaman a estas no cambian.
CREATE OR REPLACE FUNCTION public.is_physician(user_id TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."User" u
    WHERE u."id" = user_id AND u."role" IN ('DOCTOR', 'OWNER') AND u."gln" IS NOT NULL AND u."glnVerifiedAt" > (now() AT TIME ZONE 'UTC') - interval '365 days'
  );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.is_active_doctor_of_patient(user_id TEXT, patient_id TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."User" u JOIN public."Patient" p ON p."clinicId" = u."clinicId"
    WHERE u."id" = user_id AND p."id" = patient_id AND u."active"
      AND u."role" IN ('DOCTOR', 'OWNER') AND u."gln" IS NOT NULL AND u."glnVerifiedAt" > (now() AT TIME ZONE 'UTC') - interval '365 days'
  );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.is_physician_of_clinic(user_id TEXT, clinic_id TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."User" u
    WHERE u."id" = user_id AND u."clinicId" = clinic_id
      AND u."role" IN ('DOCTOR', 'OWNER') AND u."gln" IS NOT NULL AND u."glnVerifiedAt" > (now() AT TIME ZONE 'UTC') - interval '365 days'
  );
$$ LANGUAGE sql STABLE;
