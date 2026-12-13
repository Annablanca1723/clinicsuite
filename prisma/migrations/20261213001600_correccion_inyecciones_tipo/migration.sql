-- Corrección de inyecciones (F14): movimiento de stock que devuelve al lote lo de una inyección anulada.
-- Va sola: un valor nuevo de un enum no se puede usar en la misma transacción que lo crea.
ALTER TYPE "MovementType" ADD VALUE 'INJECTION_REVERSAL';
