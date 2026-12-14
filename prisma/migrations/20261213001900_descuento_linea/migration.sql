-- Descuento por línea (ronda de pruebas de usuaria, escenario 76). Se guarda en puntos básicos (1000 = 10 %)
-- y el importe de la línea ya va rebajado: así el IVA de cada tipo se calcula sobre la base real (art. 24 LIVA)
-- y la factura, el abono y la QR-factura cuadran sin líneas negativas.
ALTER TABLE "InvoiceLine" ADD COLUMN "discountBp" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_discount_range" CHECK ("discountBp" >= 0 AND "discountBp" < 10000);
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_discount_not_tardoc" CHECK ("discountBp" = 0 OR "tardocCode" IS NULL);
ALTER TABLE "CreditNoteLine" ADD COLUMN "discountBp" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CreditNoteLine" ADD CONSTRAINT "CreditNoteLine_discount_range" CHECK ("discountBp" >= 0 AND "discountBp" < 10000);

-- Importe de una línea con descuento, igual que lineNet() en src/lib/money.ts (cantidad con 2 decimales).
CREATE FUNCTION public.cs_line_net(qty NUMERIC, unit_price INT, discount_bp INT) RETURNS BIGINT AS $$
  SELECT CASE WHEN discount_bp = 0 THEN round(qty * unit_price)::bigint
              ELSE round(qty * unit_price * (10000 - discount_bp) / 10000)::bigint END
$$ LANGUAGE sql IMMUTABLE;

-- Una línea con descuento tiene que llevar exactamente su importe rebajado (no se puede «rebajar» solo en pantalla).
CREATE FUNCTION public.invoice_line_discount_check() RETURNS trigger AS $$
BEGIN
  IF NEW."discountBp" > 0 AND NEW."lineTotalRappen" <> public.cs_line_net(NEW."quantity", NEW."unitPriceRappen", NEW."discountBp") THEN
    RAISE EXCEPTION 'Importe de la línea con descuento incorrecto';
  END IF;
  IF NEW."discountBp" > 0 AND NEW."lineTotalRappen" <= 0 THEN
    RAISE EXCEPTION 'Con ese descuento la línea queda a 0 CHF';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_line_discount_check BEFORE INSERT OR UPDATE ON "InvoiceLine" FOR EACH ROW EXECUTE FUNCTION public.invoice_line_discount_check();

-- La línea abonada copia también el descuento de la factura y su importe se calcula con él.
CREATE OR REPLACE FUNCTION public.credit_note_line_check() RETURNS trigger AS $$
DECLARE il RECORD; note_invoice TEXT; already NUMERIC;
BEGIN
  SELECT "invoiceId" INTO note_invoice FROM public."CreditNote" WHERE "id" = NEW."creditNoteId";
  SELECT "invoiceId", "quantity", "unitPriceRappen", "vatRateBp", "discountBp" INTO il FROM public."InvoiceLine" WHERE "id" = NEW."invoiceLineId";
  IF NOT FOUND OR il."invoiceId" IS DISTINCT FROM note_invoice THEN
    RAISE EXCEPTION 'La línea abonada tiene que ser de la factura del abono';
  END IF;
  IF NEW."unitPriceRappen" <> il."unitPriceRappen" OR NEW."vatRateBp" <> il."vatRateBp" OR NEW."discountBp" <> il."discountBp" THEN
    RAISE EXCEPTION 'El abono lleva el mismo precio y el mismo IVA que la factura (y el mismo descuento)';
  END IF;
  IF NEW."lineTotalRappen" <> public.cs_line_net(NEW."quantity", NEW."unitPriceRappen", NEW."discountBp") THEN
    RAISE EXCEPTION 'Importe de la línea del abono incorrecto';
  END IF;
  SELECT COALESCE(SUM("quantity"), 0) INTO already FROM public."CreditNoteLine" WHERE "invoiceLineId" = NEW."invoiceLineId";
  IF already + NEW."quantity" > il."quantity" THEN
    RAISE EXCEPTION 'No se puede abonar más cantidad de la facturada';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
