-- AlterTable
ALTER TABLE "overhead_expenses" ADD COLUMN     "entryType" TEXT NOT NULL DEFAULT 'EXPENSE',
ADD COLUMN     "expenseDate" TIMESTAMP(3),
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "paidPersonally" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "paymentMethod" TEXT,
ADD COLUMN     "paymentStatus" TEXT NOT NULL DEFAULT 'PAID',
ADD COLUMN     "receiptFileName" TEXT,
ADD COLUMN     "receiptPublicId" TEXT,
ADD COLUMN     "receiptUrl" TEXT,
ADD COLUMN     "vendor" TEXT;

-- CreateIndex
CREATE INDEX "overhead_expenses_entryType_idx" ON "overhead_expenses"("entryType");

