-- Revisión PR 33 (B1): una cita que ya tiene registros clínicos (notas, inyecciones, fotos)
-- o factura no se puede pasar a OTRO DÍA (hora de Zúrich). La fecha de la prestación
-- (factura, art. 26 LIVA; TARDOC) y la trazabilidad del lote salen de esa cita.
-- Cambiar la hora dentro del mismo día sí se permite (la paciente llega tarde: misma prestación).
-- Está en la base para que lo cumpla cualquier camino: pantallas, scripts o SQL directo.
CREATE OR REPLACE FUNCTION public.appointment_day_locked_by_records() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ((NEW."startsAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Zurich')::date
     IS DISTINCT FROM ((OLD."startsAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Zurich')::date
  AND (
       EXISTS (SELECT 1 FROM public."ClinicalNote" WHERE "appointmentId" = OLD.id)
    OR EXISTS (SELECT 1 FROM public."InjectionRecord" WHERE "appointmentId" = OLD.id)
    OR EXISTS (SELECT 1 FROM public."ClinicalPhoto" WHERE "appointmentId" = OLD.id)
    OR EXISTS (SELECT 1 FROM public."Invoice" WHERE "appointmentId" = OLD.id)
  ) THEN
    RAISE EXCEPTION 'restricción «Appointment_day_locked_by_records»: la cita % tiene registros clínicos o factura y no puede cambiar de día', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER appointment_day_locked_by_records
  BEFORE UPDATE OF "startsAt" ON "Appointment"
  FOR EACH ROW EXECUTE FUNCTION public.appointment_day_locked_by_records();
