-- A tax type can be switched off: it is then no longer offered in voucher entry (old vouchers keep it).
ALTER TABLE "TaxRule" ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true;
