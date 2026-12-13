-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'DEAD', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ExportStatus" AS ENUM ('PENDING', 'RUNNING', 'READY', 'FAILED', 'EXPIRED');

-- CreateTable
CREATE TABLE "Job" (
    "id" TEXT NOT NULL,
    "queue" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'QUEUED',
    "clinicId" TEXT,
    "dedupeKey" TEXT,
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "lockedBy" TEXT,
    "lockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "Job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExportRequest" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "status" "ExportStatus" NOT NULL DEFAULT 'PENDING',
    "storageKey" TEXT,
    "bytes" BIGINT,
    "sha256" TEXT,
    "photoCount" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),

    CONSTRAINT "ExportRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Job_queue_status_runAt_idx" ON "Job"("queue", "status", "runAt");

-- CreateIndex
CREATE INDEX "Job_status_lockedUntil_idx" ON "Job"("status", "lockedUntil");

-- CreateIndex
CREATE UNIQUE INDEX "ExportRequest_storageKey_key" ON "ExportRequest"("storageKey");

-- CreateIndex
CREATE INDEX "ExportRequest_clinicId_status_idx" ON "ExportRequest"("clinicId", "status");

-- CreateIndex
CREATE INDEX "ExportRequest_patientId_createdAt_idx" ON "ExportRequest"("patientId", "createdAt");


-- Un mismo trabajo no se encola dos veces mientras está pendiente o en marcha.
CREATE UNIQUE INDEX "Job_dedupe_open" ON "Job"("queue", "dedupeKey")
  WHERE "dedupeKey" IS NOT NULL AND "status" IN ('QUEUED', 'RUNNING');
ALTER TABLE "Job" ADD CONSTRAINT "Job_attempts_check" CHECK ("attempts" >= 0 AND "maxAttempts" BETWEEN 1 AND 50);
ALTER TABLE "Job" ADD CONSTRAINT "Job_running_lease_check" CHECK ("status" <> 'RUNNING' OR ("lockedBy" IS NOT NULL AND "lockedUntil" IS NOT NULL));

-- Claves ajenas (las relaciones cruzan módulos, por eso no están en el modelo de Prisma).
ALTER TABLE "ExportRequest" ADD CONSTRAINT "ExportRequest_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE RESTRICT;
ALTER TABLE "ExportRequest" ADD CONSTRAINT "ExportRequest_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "Patient"("id") ON DELETE RESTRICT;
ALTER TABLE "ExportRequest" ADD CONSTRAINT "ExportRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT;
CREATE INDEX "ExportRequest_requestedById_idx" ON "ExportRequest"("requestedById");

-- Una exportación a la vez por clínica (auditoría de estabilidad P0-6): la base de datos lo garantiza
-- aunque dos personas pulsen a la vez.
CREATE UNIQUE INDEX "ExportRequest_one_open_per_clinic" ON "ExportRequest"("clinicId")
  WHERE "status" IN ('PENDING', 'RUNNING');
-- Lista = fichero, tamaño, huella y caducidad.
ALTER TABLE "ExportRequest" ADD CONSTRAINT "ExportRequest_ready_check" CHECK (
  "status" <> 'READY' OR ("storageKey" IS NOT NULL AND "bytes" IS NOT NULL AND "sha256" IS NOT NULL AND "expiresAt" IS NOT NULL));
