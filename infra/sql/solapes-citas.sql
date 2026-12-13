-- Paso OBLIGATORIO antes de aplicar la migración 20261213000500_concurrencia (PR 17) sobre una base que
-- ya tenga citas (volumen, staging o piloto). Revisión de especialista de la PR 17, punto C1.
-- Si devuelve filas, la migración fallaría y bloquearía los despliegues siguientes (P3009):
-- hay que resolver cada pareja a mano (anular la cita que sobre) y volver a ejecutar esta consulta
-- hasta que no devuelva nada. infra/scripts/migrar.sh la ejecuta y se detiene si hay filas.
SELECT a.id AS cita_a, b.id AS cita_b,
       a."practitionerId" = b."practitionerId" AS mismo_profesional,
       a."roomId" = b."roomId" AS misma_sala,
       a."patientId" = b."patientId" AS misma_paciente
FROM "Appointment" a
JOIN "Appointment" b ON a.id < b.id
 AND (a."practitionerId" = b."practitionerId" OR a."roomId" = b."roomId" OR a."patientId" = b."patientId")
 AND tsrange(a."startsAt", a."endsAt", '[)') && tsrange(b."startsAt", b."endsAt", '[)')
WHERE a.status IN ('BOOKED','CONFIRMED','ARRIVED','DONE')
  AND b.status IN ('BOOKED','CONFIRMED','ARRIVED','DONE');
