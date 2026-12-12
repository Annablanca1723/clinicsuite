-- AlterTable
ALTER TABLE "Clinic" ADD COLUMN     "retentionYears" INTEGER NOT NULL DEFAULT 20;

-- AlterTable
ALTER TABLE "ClinicalPhoto" ADD COLUMN     "destroyedAt" TIMESTAMP(3);

