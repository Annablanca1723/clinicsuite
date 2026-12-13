-- Notas de tratamiento de la esteticista en la clínica médica (ronda de pruebas de usuaria 10, F19).
-- Van en la misma tabla que las notas clínicas (mismo cifrado, mismo bloqueo al firmar, misma conservación y
-- exportación), marcadas con su tipo. La esteticista solo escribe y lee las de tipo TREATMENT.
CREATE TYPE "NoteKind" AS ENUM ('CLINICAL', 'TREATMENT');
ALTER TABLE "ClinicalNote" ADD COLUMN "kind" "NoteKind" NOT NULL DEFAULT 'CLINICAL';
CREATE INDEX "ClinicalNote_patientId_kind_idx" ON "ClinicalNote"("patientId", "kind");

-- Una esteticista nunca escribe en la historia clínica, y el tipo de una nota no cambia después
-- (si cambiara, una nota clínica pasaría a la vista de la esteticista).
CREATE FUNCTION public.clinical_note_kind_check() RETURNS trigger AS $$
DECLARE author_role TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."kind" IS DISTINCT FROM OLD."kind" THEN
    RAISE EXCEPTION 'El tipo de una nota no se puede cambiar';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT "role"::text INTO author_role FROM public."User" WHERE "id" = NEW."authorId";
    IF author_role = 'THERAPIST' AND NEW."kind" <> 'TREATMENT' THEN
      RAISE EXCEPTION 'Una esteticista solo escribe notas de tratamiento';
    END IF;
    IF NEW."kind" = 'TREATMENT' AND author_role IS DISTINCT FROM 'THERAPIST' THEN
      RAISE EXCEPTION 'Las notas de tratamiento son de la esteticista';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER clinical_note_kind_check BEFORE INSERT OR UPDATE ON "ClinicalNote" FOR EACH ROW EXECUTE FUNCTION public.clinical_note_kind_check();
