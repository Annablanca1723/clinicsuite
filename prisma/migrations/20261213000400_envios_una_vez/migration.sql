-- Envíos de formulario de un solo uso (2ª ronda de pruebas N2: doble clic).
-- CreateTable
CREATE TABLE "FormSubmission" (
    "key" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "resultUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FormSubmission_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "FormSubmission_createdAt_idx" ON "FormSubmission"("createdAt");

