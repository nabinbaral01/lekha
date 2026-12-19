-- पेस्की: giving an advance and settling it are voucher modes of their own, so each advance can be followed until it is cleared.
ALTER TYPE "VoucherMode" ADD VALUE 'ADVANCE';
ALTER TYPE "VoucherMode" ADD VALUE 'SETTLEMENT';
ALTER TABLE "Voucher" ADD COLUMN "advanceId" TEXT;
ALTER TABLE "Voucher" ADD COLUMN "dueBs" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Voucher" ADD COLUMN "advanceHeadId" TEXT;
CREATE INDEX "Voucher_advanceId_idx" ON "Voucher"("advanceId");
