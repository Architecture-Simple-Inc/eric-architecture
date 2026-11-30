-- Bank (ACH) payments clear over a few business days. These statuses mark a
-- payment that is on its way but not yet received.
ALTER TYPE "InvoiceStatus" ADD VALUE 'PROCESSING';
ALTER TYPE "PaymentStatus" ADD VALUE 'PROCESSING';
ALTER TYPE "ShopOrderStatus" ADD VALUE 'PAYMENT_PROCESSING';

-- Consultation fees already on file were paid by card, so they are PAID.
ALTER TABLE "project_requests" ADD COLUMN "consultationPaymentStatus" TEXT NOT NULL DEFAULT 'PAID';

-- The Shop expense that bought a product's stock.
ALTER TABLE "products" ADD COLUMN "shopExpenseId" TEXT;
CREATE INDEX "products_shopExpenseId_idx" ON "products"("shopExpenseId");
ALTER TABLE "products" ADD CONSTRAINT "products_shopExpenseId_fkey" FOREIGN KEY ("shopExpenseId") REFERENCES "shop_expenses"("id") ON DELETE SET NULL ON UPDATE CASCADE;
