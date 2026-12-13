-- Abonos (notas de crédito, art. 41 LIVA) y R1 de la revisión fiscal de la PR 13.
-- Una factura emitida no se cambia nunca: se corrige con un abono, documento propio con número, referencia a la
-- factura y lo abonado por tipo de IVA. Si ya se había cobrado de más, el abono registra la devolución.
-- Todo se comprueba también aquí, en la base: la aplicación no es la única puerta.

CREATE TABLE "CreditNote" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT NOT NULL,
    "subtotalRappen" INTEGER NOT NULL,
    "vatRappen" INTEGER NOT NULL,
    "totalRappen" INTEGER NOT NULL,
    "refundRappen" INTEGER NOT NULL DEFAULT 0,
    "refundMethod" "PaymentMethod",
    "userId" TEXT NOT NULL,
    CONSTRAINT "CreditNote_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CreditNote_amounts_valid" CHECK ("subtotalRappen" > 0 AND "vatRappen" >= 0 AND "totalRappen" > 0 AND "refundRappen" >= 0),
    CONSTRAINT "CreditNote_refund_has_method" CHECK (("refundRappen" = 0) = ("refundMethod" IS NULL)),
    CONSTRAINT "CreditNote_reason_required" CHECK (length("reason") > 0),
    CONSTRAINT "CreditNote_number_format" CHECK ("number" ~ '^C-[0-9]{4}-[0-9]{5,}$')
);

CREATE TABLE "CreditNoteLine" (
    "id" TEXT NOT NULL,
    "creditNoteId" TEXT NOT NULL,
    "invoiceLineId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(10,2) NOT NULL,
    "unitPriceRappen" INTEGER NOT NULL,
    "vatRateBp" INTEGER NOT NULL,
    "lineTotalRappen" INTEGER NOT NULL,
    CONSTRAINT "CreditNoteLine_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CreditNoteLine_quantity_positive" CHECK ("quantity" > 0)
);

CREATE TABLE "CreditNoteCounter" (
    "clinicId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "last" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "CreditNoteCounter_pkey" PRIMARY KEY ("clinicId","year")
);

CREATE INDEX "CreditNote_invoiceId_idx" ON "CreditNote"("invoiceId");
CREATE UNIQUE INDEX "CreditNote_clinicId_number_key" ON "CreditNote"("clinicId", "number");
CREATE INDEX "CreditNoteLine_creditNoteId_idx" ON "CreditNoteLine"("creditNoteId");
CREATE INDEX "CreditNoteLine_invoiceLineId_idx" ON "CreditNoteLine"("invoiceLineId");

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CreditNoteLine" ADD CONSTRAINT "CreditNoteLine_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "CreditNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CreditNoteLine" ADD CONSTRAINT "CreditNoteLine_invoiceLineId_fkey" FOREIGN KEY ("invoiceLineId") REFERENCES "InvoiceLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Sumas de una factura (lo abonado, lo cobrado y lo devuelto), para las reglas de abajo.
CREATE FUNCTION public.cs_invoice_credited(invoice_id TEXT) RETURNS BIGINT AS $$
  SELECT COALESCE(SUM("totalRappen"), 0) FROM public."CreditNote" WHERE "invoiceId" = invoice_id
$$ LANGUAGE sql STABLE;
CREATE FUNCTION public.cs_invoice_refunded(invoice_id TEXT) RETURNS BIGINT AS $$
  SELECT COALESCE(SUM("refundRappen"), 0) FROM public."CreditNote" WHERE "invoiceId" = invoice_id
$$ LANGUAGE sql STABLE;
CREATE FUNCTION public.cs_invoice_paid(invoice_id TEXT) RETURNS BIGINT AS $$
  SELECT COALESCE(SUM("amountRappen"), 0) FROM public."Payment" WHERE "invoiceId" = invoice_id
$$ LANGUAGE sql STABLE;

-- Un abono y sus líneas no se cambian ni se borran: si está mal, se emite otra factura.
CREATE FUNCTION public.credit_note_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Un abono emitido no se cambia ni se borra (%)', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER credit_note_immutable BEFORE UPDATE OR DELETE ON "CreditNote" FOR EACH ROW EXECUTE FUNCTION public.credit_note_immutable();
CREATE TRIGGER credit_note_line_immutable BEFORE UPDATE OR DELETE ON "CreditNoteLine" FOR EACH ROW EXECUTE FUNCTION public.credit_note_immutable();
CREATE TRIGGER credit_note_no_truncate BEFORE TRUNCATE ON "CreditNote" FOR EACH STATEMENT EXECUTE FUNCTION public.billing_no_truncate();
CREATE TRIGGER credit_note_line_no_truncate BEFORE TRUNCATE ON "CreditNoteLine" FOR EACH STATEMENT EXECUTE FUNCTION public.billing_no_truncate();
CREATE TRIGGER credit_note_counter_no_truncate BEFORE TRUNCATE ON "CreditNoteCounter" FOR EACH STATEMENT EXECUTE FUNCTION public.billing_no_truncate();

-- Al crear un abono: solo de una factura privada emitida o cobrada de la misma clínica. La factura queda
-- bloqueada (FOR UPDATE) hasta el final de la transacción: dos abonos o un abono y un cobro van en fila.
CREATE FUNCTION public.credit_note_insert_check() RETURNS trigger AS $$
DECLARE inv RECORD;
BEGIN
  SELECT "clinicId", "status"::text AS status, "billingType"::text AS billing INTO inv
    FROM public."Invoice" WHERE "id" = NEW."invoiceId" FOR UPDATE;
  IF NOT FOUND OR inv."clinicId" IS DISTINCT FROM NEW."clinicId" THEN
    RAISE EXCEPTION 'El abono tiene que ser de una factura de la misma clínica';
  END IF;
  IF inv.status NOT IN ('ISSUED', 'PAID') THEN
    RAISE EXCEPTION 'Solo se abonan facturas emitidas o cobradas (estado %)', inv.status;
  END IF;
  IF inv.billing <> 'PRIVATE' THEN
    RAISE EXCEPTION 'Una factura TARDOC se corrige con la caja de enfermedad, no con un abono';
  END IF;
  -- R1 (revisión fiscal PR 31): quien hace el abono es de la misma clínica.
  IF NOT EXISTS (SELECT 1 FROM public."User" u WHERE u."id" = NEW."userId" AND u."clinicId" = NEW."clinicId") THEN
    RAISE EXCEPTION 'Quien hace el abono tiene que ser de la misma clínica';
  END IF;
  -- M2 (revisión fiscal PR 31): la fecha del abono es el momento en que se hace. Nunca atrasada ni adelantada:
  -- la reducción del IVA cuenta en el periodo en que se concede (art. 41 LIVA) y la devolución, en la caja de hoy.
  NEW."issuedAt" := now() AT TIME ZONE 'UTC';
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER credit_note_insert_check BEFORE INSERT ON "CreditNote" FOR EACH ROW EXECUTE FUNCTION public.credit_note_insert_check();

-- Cada línea abonada copia la línea de la factura (precio e IVA) y nunca se abona más cantidad de la facturada.
CREATE FUNCTION public.credit_note_line_check() RETURNS trigger AS $$
DECLARE il RECORD; note_invoice TEXT; already NUMERIC;
BEGIN
  SELECT "invoiceId" INTO note_invoice FROM public."CreditNote" WHERE "id" = NEW."creditNoteId";
  SELECT "invoiceId", "quantity", "unitPriceRappen", "vatRateBp" INTO il FROM public."InvoiceLine" WHERE "id" = NEW."invoiceLineId";
  IF NOT FOUND OR il."invoiceId" IS DISTINCT FROM note_invoice THEN
    RAISE EXCEPTION 'La línea abonada tiene que ser de la factura del abono';
  END IF;
  IF NEW."unitPriceRappen" <> il."unitPriceRappen" OR NEW."vatRateBp" <> il."vatRateBp" THEN
    RAISE EXCEPTION 'El abono lleva el mismo precio y el mismo IVA que la factura';
  END IF;
  IF NEW."lineTotalRappen" <> round(NEW."quantity" * NEW."unitPriceRappen") THEN
    RAISE EXCEPTION 'Importe de la línea del abono incorrecto';
  END IF;
  SELECT COALESCE(SUM("quantity"), 0) INTO already FROM public."CreditNoteLine" WHERE "invoiceLineId" = NEW."invoiceLineId";
  IF already + NEW."quantity" > il."quantity" THEN
    RAISE EXCEPTION 'No se puede abonar más cantidad de la facturada';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER credit_note_line_check BEFORE INSERT ON "CreditNoteLine" FOR EACH ROW EXECUTE FUNCTION public.credit_note_line_check();

-- IVA por tipo de un conjunto de líneas, con el mismo redondeo que la factura (src/lib/money.ts invoiceTotals):
-- base agrupada por tipo y round(base × bp / 10 000) por tipo.
CREATE FUNCTION public.cs_vat_of(base BIGINT, bp INT) RETURNS BIGINT AS $$
  SELECT round(base::numeric * bp / 10000)::bigint
$$ LANGUAGE sql IMMUTABLE;

-- Al terminar la transacción (diferido, cuando ya están las líneas): el abono cuadra con sus líneas, su IVA es
-- el que corresponde a cada tipo (M1 de la revisión fiscal PR 31), no se abona más que lo facturado, no se
-- devuelve más de lo cobrado y no queda nada cobrado de más.
--  · Abono que deja la factura a cero (el último): por cada tipo, IVA = IVA facturado − IVA ya abonado, y
--    total = total facturado − total ya abonado (sin restos de redondeo).
--  · Cualquier otro: IVA = Σ por tipo round(base × bp / 10 000); total = base + IVA redondeado a 5 cts.
CREATE FUNCTION public.credit_note_totals_check() RETURNS trigger AS $$
DECLARE sub BIGINT; n INT; inv RECORD; credited BIGINT; expected_vat BIGINT; final BOOLEAN; left_qty NUMERIC;
BEGIN
  SELECT COALESCE(SUM("lineTotalRappen"), 0), COUNT(*) INTO sub, n FROM public."CreditNoteLine" WHERE "creditNoteId" = NEW."id";
  IF n = 0 THEN RAISE EXCEPTION 'Un abono necesita al menos una línea'; END IF;
  IF sub <> NEW."subtotalRappen" THEN RAISE EXCEPTION 'El subtotal del abono no cuadra con sus líneas'; END IF;
  SELECT "totalRappen", "subtotalRappen", "vatRappen" INTO inv FROM public."Invoice" WHERE "id" = NEW."invoiceId";
  credited := public.cs_invoice_credited(NEW."invoiceId");
  final := credited = inv."totalRappen";
  -- Cantidad de la factura que queda sin abonar (contando este abono).
  SELECT COALESCE(SUM(il."quantity" - COALESCE((SELECT SUM(cl."quantity") FROM public."CreditNoteLine" cl WHERE cl."invoiceLineId" = il."id"), 0)), 0)
    INTO left_qty FROM public."InvoiceLine" il WHERE il."invoiceId" = NEW."invoiceId";

  IF final THEN
    -- N1 (2ª revisión fiscal PR 31): el abono que cierra la factura tiene que abonar todo lo que quedaba. Si no,
    -- se podría declarar el total completo (con su IVA) abonando solo una línea sin IVA.
    IF left_qty <> 0 THEN
      RAISE EXCEPTION 'Un abono por el total que queda tiene que abonar todas las líneas que quedan';
    END IF;
    -- Por tipo: lo facturado menos lo abonado en los abonos anteriores (todos ellos no finales).
    SELECT COALESCE(SUM(public.cs_vat_of(f.base, f.bp) - COALESCE(p.vat, 0)), 0) INTO expected_vat
      FROM (SELECT "vatRateBp" AS bp, SUM("lineTotalRappen") AS base FROM public."InvoiceLine" WHERE "invoiceId" = NEW."invoiceId" GROUP BY 1) f
      LEFT JOIN (
        SELECT x.bp, SUM(public.cs_vat_of(x.base, x.bp)) AS vat FROM (
          SELECT l."creditNoteId", l."vatRateBp" AS bp, SUM(l."lineTotalRappen") AS base
            FROM public."CreditNoteLine" l JOIN public."CreditNote" c ON c."id" = l."creditNoteId"
           WHERE c."invoiceId" = NEW."invoiceId" AND c."id" <> NEW."id" GROUP BY 1, 2) x
        GROUP BY x.bp) p ON p.bp = f.bp;
    IF NEW."vatRappen" <> expected_vat THEN
      RAISE EXCEPTION 'El IVA del abono no es el que corresponde a cada tipo (debería ser %)', expected_vat;
    END IF;
  ELSE
    SELECT COALESCE(SUM(public.cs_vat_of(base, bp)), 0) INTO expected_vat
      FROM (SELECT "vatRateBp" AS bp, SUM("lineTotalRappen") AS base FROM public."CreditNoteLine" WHERE "creditNoteId" = NEW."id" GROUP BY 1) t;
    IF NEW."vatRappen" <> expected_vat THEN
      RAISE EXCEPTION 'El IVA del abono no es el que corresponde a cada tipo (debería ser %)', expected_vat;
    END IF;
    IF NEW."totalRappen" <> round((NEW."subtotalRappen" + NEW."vatRappen")::numeric / 5) * 5 THEN
      RAISE EXCEPTION 'El total del abono no es base + IVA redondeado a 5 cts.';
    END IF;
    -- Si ya está abonada toda la cantidad, este abono tenía que ser el último (y cuadrar con el total).
    IF left_qty = 0 THEN
      RAISE EXCEPTION 'Este abono deja abonada toda la factura: tiene que cuadrar con su total';
    END IF;
  END IF;

  IF credited > inv."totalRappen"
     OR (SELECT SUM("subtotalRappen") FROM public."CreditNote" WHERE "invoiceId" = NEW."invoiceId") > inv."subtotalRappen"
     OR (SELECT SUM("vatRappen") FROM public."CreditNote" WHERE "invoiceId" = NEW."invoiceId") > inv."vatRappen" THEN
    RAISE EXCEPTION 'Se abonaría más de lo facturado';
  END IF;
  IF public.cs_invoice_refunded(NEW."invoiceId") > public.cs_invoice_paid(NEW."invoiceId") THEN
    RAISE EXCEPTION 'No se puede devolver más de lo cobrado';
  END IF;
  IF public.cs_invoice_paid(NEW."invoiceId") - public.cs_invoice_refunded(NEW."invoiceId")
     > inv."totalRappen" - credited THEN
    RAISE EXCEPTION 'Tras el abono queda dinero cobrado de más: registra la devolución';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER credit_note_totals_check AFTER INSERT ON "CreditNote" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.credit_note_totals_check();

-- Cobros: además de ir solo a facturas emitidas, nunca más de lo que queda por pagar (total − abonado − neto cobrado).
CREATE OR REPLACE FUNCTION public.payment_immutable() RETURNS trigger AS $$
DECLARE st TEXT; total INT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "status", "totalRappen" INTO st, total FROM public."Invoice" WHERE "id" = NEW."invoiceId" FOR UPDATE;
    IF st IS DISTINCT FROM 'ISSUED' THEN
      RAISE EXCEPTION 'Solo se registran cobros de facturas emitidas y pendientes';
    END IF;
    IF NEW."amountRappen" <= 0 OR public.cs_invoice_paid(NEW."invoiceId") - public.cs_invoice_refunded(NEW."invoiceId") + NEW."amountRappen"
         > total - public.cs_invoice_credited(NEW."invoiceId") THEN
      RAISE EXCEPTION 'El cobro supera lo que queda por pagar';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Un cobro registrado no se cambia ni se borra: se corrige con un abono';
END $$ LANGUAGE plpgsql;

-- Estados de la factura (M1 de la PR 13) con los abonos y R1:
--  · emitida → anulada solo si no tiene cobros ni abonos (con cobros: abono y devolución);
--  · emitida → cobrada solo si lo cobrado (menos lo devuelto) es lo que queda tras los abonos;
--  · emitida o cobrada → abonada solo si los abonos cubren el total.
CREATE OR REPLACE FUNCTION public.invoice_issued_frozen() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW."status" <> 'DRAFT' THEN
    RAISE EXCEPTION 'Una factura se crea en borrador y después se emite';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'DRAFT' AND NEW."status" IN ('ISSUED', 'CANCELLED')) OR
       (OLD."status" = 'ISSUED' AND NEW."status" IN ('PAID', 'CANCELLED', 'CREDITED')) OR
       (OLD."status" = 'PAID' AND NEW."status" = 'CREDITED')) THEN
    RAISE EXCEPTION 'Cambio de estado de factura no permitido (% → %): una factura anulada, cobrada o abonada no vuelve atrás', OLD."status", NEW."status";
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" = 'ISSUED' AND NEW."status" = 'CANCELLED' THEN
    IF EXISTS (SELECT 1 FROM public."Payment" WHERE "invoiceId" = NEW."id") OR EXISTS (SELECT 1 FROM public."CreditNote" WHERE "invoiceId" = NEW."id") THEN
      RAISE EXCEPTION 'Una factura con cobros o abonos no se anula: se corrige con un abono';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" = 'ISSUED' AND NEW."status" = 'PAID' THEN
    IF public.cs_invoice_paid(NEW."id") - public.cs_invoice_refunded(NEW."id") <> NEW."totalRappen" - public.cs_invoice_credited(NEW."id")
       OR NEW."totalRappen" - public.cs_invoice_credited(NEW."id") <= 0 THEN
      RAISE EXCEPTION 'Una factura pasa a cobrada solo cuando está pagado todo lo que queda';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."status" = 'CREDITED' AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF public.cs_invoice_credited(NEW."id") <> NEW."totalRappen" THEN
      RAISE EXCEPTION 'Una factura pasa a abonada solo cuando los abonos cubren todo el total';
    END IF;
  END IF;
  -- Al emitir (de borrador a emitida): todo lo que exige una factura válida.
  IF TG_OP = 'UPDATE' AND OLD."status" = 'DRAFT' AND NEW."status" = 'ISSUED' THEN
    IF NEW."dueAt" IS NULL OR NEW."paymentReference" IS NULL OR NEW."creditorSnapshot" IS NULL OR NEW."number" IS NULL
       OR NEW."issuedAt" IS NULL OR NEW."serviceDate" IS NULL THEN
      RAISE EXCEPTION 'Una factura se emite con número, fecha, fecha de la prestación, vencimiento, referencia de pago y datos del emisor';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public."InvoiceLine" WHERE "invoiceId" = NEW."id") THEN
      RAISE EXCEPTION 'La factura no tiene líneas';
    END IF;
    -- El IVA que figura en una factura se debe aunque no correspondiera (art. 27 al. 2 LIVA).
    IF (NEW."vatRappen" > 0 OR EXISTS (SELECT 1 FROM public."InvoiceLine" WHERE "invoiceId" = NEW."id" AND "vatRateBp" > 0))
       AND COALESCE(NEW."creditorSnapshot"->>'vatNumber', '') = '' THEN
      RAISE EXCEPTION 'Una factura con IVA necesita el nº de IVA de la clínica';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" <> 'DRAFT' AND (
       (NEW."number", NEW."issuedAt", NEW."clinicId", NEW."patientId", NEW."billingType", NEW."subtotalRappen", NEW."vatRappen",
        NEW."totalRappen", NEW."dueAt", NEW."paymentReference", NEW."creditorSnapshot", NEW."debtorSnapshot", NEW."serviceDate", NEW."providerId")
       IS DISTINCT FROM
       (OLD."number", OLD."issuedAt", OLD."clinicId", OLD."patientId", OLD."billingType", OLD."subtotalRappen", OLD."vatRappen",
        OLD."totalRappen", OLD."dueAt", OLD."paymentReference", OLD."creditorSnapshot", OLD."debtorSnapshot", OLD."serviceDate", OLD."providerId")) THEN
    RAISE EXCEPTION 'Una factura emitida no se puede cambiar: se anula y se hace otra';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
