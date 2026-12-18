-- Finalised vouchers can be corrected while this is switched on (off by default).
ALTER TABLE "Organization" ADD COLUMN "editFinalised" BOOLEAN NOT NULL DEFAULT false;

-- One row per correction: what changed, why, by whom. Kept even while the voucher is in the recycle bin.
CREATE TABLE "VoucherRevision" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "fundId" TEXT NOT NULL,
    "fiscalYearId" TEXT NOT NULL,
    "voucherId" TEXT NOT NULL,
    "voucherNumber" INTEGER,
    "revision" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "editedById" TEXT NOT NULL,
    "editedBy" TEXT NOT NULL,
    "editedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changes" JSONB NOT NULL,

    CONSTRAINT "VoucherRevision_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "VoucherRevision_voucherId_revision_key" ON "VoucherRevision"("voucherId", "revision");
CREATE INDEX "VoucherRevision_orgId_fiscalYearId_editedAt_idx" ON "VoucherRevision"("orgId", "fiscalYearId", "editedAt");
