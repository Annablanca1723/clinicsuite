-- Revisión fiscal PR 26: un servicio solo cuenta como asistencia sanitaria curativa (y su línea sale marcada
-- «curativa» sin que nadie la marque a mano) si está clasificado expresamente como tal. Un «sin IVA fijo»
-- (FIXED 0) es ambiguo: un peeling mal configurado y hecho por enfermería saldría al 0 % «curativo».
ALTER TYPE "ServiceVatRule" ADD VALUE 'CURATIVE';
