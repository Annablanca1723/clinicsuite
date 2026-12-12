-- AlterTable
ALTER TABLE "Clinic" ADD COLUMN     "retentionYears" INTEGER NOT NULL DEFAULT 20;

-- AlterTable
ALTER TABLE "ClinicalPhoto" ADD COLUMN     "blobRemovedAt" TIMESTAMP(3),
ADD COLUMN     "destroyedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ClinicalHold" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),
    "releasedById" TEXT,

    CONSTRAINT "ClinicalHold_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClinicalHold_patientId_idx" ON "ClinicalHold"("patientId");

-- AddForeignKey
ALTER TABLE "ClinicalHold" ADD CONSTRAINT "ClinicalHold_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "Patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Plazo mínimo de conservación: 20 años (art. 128a y 60 al. 1bis CO; FMH 2023; EDÖB).
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_retentionYears_min20" CHECK ("retentionYears" >= 20);

-- El motivo de retirada pasa a ser un código de lista cerrada (sin texto libre). Los motivos
-- anteriores (cifrados, solo datos de demostración) se convierten en «OTHER».
UPDATE "ClinicalPhoto" SET "retractReason" = 'OTHER' WHERE "retractReason" IS NOT NULL;
ALTER TABLE "ClinicalPhoto" ADD CONSTRAINT "ClinicalPhoto_retractReason_code"
  CHECK ("retractReason" IS NULL OR "retractReason" IN ('WRONG_PATIENT', 'DUPLICATE', 'QUALITY', 'OTHER'));

-- Bloqueo legal: motivo cerrado y como mucho uno activo por paciente.
ALTER TABLE "ClinicalHold" ADD CONSTRAINT "ClinicalHold_reason_code" CHECK ("reason" IN ('CLAIM', 'AUTHORITY'));
CREATE UNIQUE INDEX "ClinicalHold_one_active" ON "ClinicalHold"("patientId") WHERE "releasedAt" IS NULL;
