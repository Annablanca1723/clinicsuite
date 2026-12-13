-- Concurrencia (auditoría de estabilidad P0-1 y P0-2; pruebas de volumen R7; 2ª ronda N10).
-- «Lo que no puede pasar lo impide la base de datos»: dos citas activas que se solapan para el mismo
-- profesional, la misma sala o la misma paciente no pueden existir, aunque se reserven a la vez.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Citas activas = las que ocupan el hueco (no las anuladas ni las de «no vino").
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_no_overlap_practitioner"
  EXCLUDE USING gist ("practitionerId" WITH =, tsrange("startsAt", "endsAt", '[)') WITH &&)
  WHERE ("status" IN ('BOOKED', 'CONFIRMED', 'ARRIVED', 'DONE'));
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_no_overlap_room"
  EXCLUDE USING gist ("roomId" WITH =, tsrange("startsAt", "endsAt", '[)') WITH &&)
  WHERE ("roomId" IS NOT NULL AND "status" IN ('BOOKED', 'CONFIRMED', 'ARRIVED', 'DONE'));
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_no_overlap_patient"
  EXCLUDE USING gist ("patientId" WITH =, tsrange("startsAt", "endsAt", '[)') WITH &&)
  WHERE ("status" IN ('BOOKED', 'CONFIRMED', 'ARRIVED', 'DONE'));
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_ends_after_start" CHECK ("endsAt" > "startsAt");

-- Bloqueo optimista: cada cambio sube la versión. La aplicación guarda con «WHERE version = la que leí»;
-- si otra persona guardó antes, no se pisa nada y se avisa.
ALTER TABLE "Appointment" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Clinic" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Patient" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

CREATE FUNCTION bump_version() RETURNS trigger AS $$
BEGIN
  NEW."version" := OLD."version" + 1;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER patient_bump_version BEFORE UPDATE ON "Patient" FOR EACH ROW EXECUTE FUNCTION bump_version();
CREATE TRIGGER appointment_bump_version BEFORE UPDATE ON "Appointment" FOR EACH ROW EXECUTE FUNCTION bump_version();
CREATE TRIGGER clinic_bump_version BEFORE UPDATE ON "Clinic" FOR EACH ROW EXECUTE FUNCTION bump_version();
