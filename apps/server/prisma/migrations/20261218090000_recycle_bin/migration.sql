-- Recycle bin: each row is one "start afresh", holding every voucher that was removed, exactly as it was.
CREATE TABLE "RecycleBatch" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "removedById" TEXT NOT NULL,
    "removedBy" TEXT NOT NULL,
    "removedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voucherCount" INTEGER NOT NULL,
    "refIds" TEXT[],
    "data" JSONB NOT NULL,

    CONSTRAINT "RecycleBatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RecycleBatch_orgId_removedAt_idx" ON "RecycleBatch"("orgId", "removedAt");
