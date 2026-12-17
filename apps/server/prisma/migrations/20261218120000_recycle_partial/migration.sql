-- Vouchers can be restored from the recycle bin one by one: marks a batch some of whose vouchers are already back.
ALTER TABLE "RecycleBatch" ADD COLUMN "partial" BOOLEAN NOT NULL DEFAULT false;
