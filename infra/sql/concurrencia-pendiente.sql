-- ¿Hay citas y aún no se ha aplicado la migración de concurrencia (PR 17)? Devuelve t o f.
SELECT to_regclass('public."Appointment"') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Appointment_no_overlap_patient');
