-- Abonos (art. 41 LIVA): estado «abonada» para una factura que un abono cubre entera.
-- Va sola en su migración: un valor nuevo de un enum no se puede usar en la misma transacción que lo crea.
ALTER TYPE "InvoiceStatus" ADD VALUE 'CREDITED';
