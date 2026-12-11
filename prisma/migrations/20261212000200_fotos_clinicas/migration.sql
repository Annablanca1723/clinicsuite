-- CreateEnum
CREATE TYPE "ConsentKind" AS ENUM ('TREATMENT', 'PHOTOS');

-- CreateEnum
CREATE TYPE "PhotoKind" AS ENUM ('BEFORE', 'AFTER', 'FOLLOW_UP');

-- AlterTable
ALTER TABLE "Patient" DROP COLUMN "photoConsent";

-- AlterTable
ALTER TABLE "ConsentTemplate" ADD COLUMN     "kind" "ConsentKind" NOT NULL DEFAULT 'TREATMENT';

-- CreateTable
CREATE TABLE "ClinicalPhoto" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "appointmentId" TEXT,
    "kind" "PhotoKind" NOT NULL,
    "zone" TEXT,
    "note" TEXT,
    "storageKey" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "ClinicalPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClinicalPhoto_storageKey_key" ON "ClinicalPhoto"("storageKey");

-- CreateIndex
CREATE INDEX "ClinicalPhoto_patientId_takenAt_idx" ON "ClinicalPhoto"("patientId", "takenAt");

-- AddForeignKey
ALTER TABLE "ClinicalPhoto" ADD CONSTRAINT "ClinicalPhoto_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "Patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicalPhoto" ADD CONSTRAINT "ClinicalPhoto_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

