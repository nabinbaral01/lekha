-- Salary tracking: workers by category and what each was paid each month. Stands alone: no link to vouchers or budget.
CREATE TABLE "SalaryCategory" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalaryCategory_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SalaryCategory_orgId_name_key" ON "SalaryCategory"("orgId", "name");

CREATE TABLE "SalaryWorker" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "post" TEXT NOT NULL DEFAULT '',
    "phone" TEXT NOT NULL DEFAULT '',
    "address" TEXT NOT NULL DEFAULT '',
    "bankName" TEXT NOT NULL DEFAULT '',
    "accountNo" TEXT NOT NULL DEFAULT '',
    "monthly" BIGINT NOT NULL DEFAULT 0,
    "joinedBs" TEXT NOT NULL DEFAULT '',
    "note" TEXT NOT NULL DEFAULT '',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalaryWorker_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SalaryWorker_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "SalaryCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "SalaryWorker_orgId_idx" ON "SalaryWorker"("orgId");

CREATE TABLE "SalaryEntry" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "bsYear" INTEGER NOT NULL,
    "bsMonth" INTEGER NOT NULL,
    "basic" BIGINT NOT NULL,
    "allowance" BIGINT NOT NULL DEFAULT 0,
    "deduction" BIGINT NOT NULL DEFAULT 0,
    "paidOn" TEXT NOT NULL DEFAULT '',
    "note" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "SalaryEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SalaryEntry_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "SalaryWorker"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SalaryEntry_workerId_bsYear_bsMonth_key" ON "SalaryEntry"("workerId", "bsYear", "bsMonth");
CREATE INDEX "SalaryEntry_orgId_bsYear_bsMonth_idx" ON "SalaryEntry"("orgId", "bsYear", "bsMonth");
