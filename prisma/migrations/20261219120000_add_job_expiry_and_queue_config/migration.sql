-- AlterTable
ALTER TABLE "Job" ADD COLUMN "expiredAt" TIMESTAMP(3), ADD COLUMN "reactivatedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ScoringConfig" ADD COLUMN "queueConfig" JSONB;

-- CreateIndex
CREATE INDEX "Job_expiredAt_idx" ON "Job"("expiredAt");
