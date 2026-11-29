-- AlterTable
ALTER TABLE "shop_order_items" ADD COLUMN     "promotionCode" TEXT,
ADD COLUMN     "promotionDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "promotionId" TEXT,
ADD COLUMN     "promotionTermsText" TEXT,
ADD COLUMN     "regularUnitPrice" DECIMAL(10,2);

-- AlterTable
ALTER TABLE "shop_orders" ADD COLUMN     "promotionDiscountTotal" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "shop_order_items_promotionId_idx" ON "shop_order_items"("promotionId");

-- AddForeignKey
ALTER TABLE "shop_order_items" ADD CONSTRAINT "shop_order_items_promotionId_fkey" FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

