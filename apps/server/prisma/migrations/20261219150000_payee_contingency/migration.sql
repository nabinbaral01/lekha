-- Contingency is chosen bill by bill. Vouchers made before this counted every bill.
ALTER TABLE "VoucherPayee" ADD COLUMN "contingency" BOOLEAN NOT NULL DEFAULT false;
UPDATE "VoucherPayee" p SET "contingency" = true FROM "Voucher" v WHERE v."id" = p."voucherId" AND v."contingencyBp" > 0;
