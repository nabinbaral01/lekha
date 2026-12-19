-- Contingency on capital works: which expense heads may use it and at what rate (basis points; null = not used),
-- and the rate a voucher used (0 = none).
ALTER TABLE "LedgerAccount" ADD COLUMN "contingencyBp" INTEGER;
ALTER TABLE "Voucher" ADD COLUMN "contingencyBp" INTEGER NOT NULL DEFAULT 0;
