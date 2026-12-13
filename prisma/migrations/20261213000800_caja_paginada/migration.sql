-- Caja paginada (ronda de 117 pruebas, 110): listar por clínica en orden de creación y filtrar por estado y
-- vencimiento sin recorrer todas las facturas de todas las clínicas.
CREATE INDEX "Invoice_clinic_created_idx" ON "Invoice" ("clinicId", "createdAt" DESC, "id" DESC);
CREATE INDEX "Invoice_clinic_status_due_idx" ON "Invoice" ("clinicId", "status", "dueAt");
