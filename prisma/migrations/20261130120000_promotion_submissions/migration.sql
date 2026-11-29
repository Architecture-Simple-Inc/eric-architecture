-- CreateEnum
CREATE TYPE "PromotionSubmissionStatus" AS ENUM ('PENDING_REVIEW', 'ACCEPTED', 'DECLINED');

-- AlterTable
ALTER TABLE "project_requests" ADD COLUMN     "promotionDecidedAt" TIMESTAMP(3),
ADD COLUMN     "promotionDecidedById" TEXT,
ADD COLUMN     "promotionId" TEXT,
ADD COLUMN     "promotionIdentifier" TEXT,
ADD COLUMN     "promotionSequence" INTEGER,
ADD COLUMN     "promotionStatus" "PromotionSubmissionStatus",
ADD COLUMN     "promotionTermsAcceptedAt" TIMESTAMP(3),
ADD COLUMN     "promotionTermsVersionId" TEXT;

-- AlterTable
ALTER TABLE "proposals" ADD COLUMN     "promotionDiscount" DECIMAL(10,2),
ADD COLUMN     "promotionId" TEXT,
ADD COLUMN     "promotionIdentifier" TEXT,
ADD COLUMN     "promotionLabel" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "project_requests_promotionIdentifier_key" ON "project_requests"("promotionIdentifier");

-- CreateIndex
CREATE INDEX "project_requests_promotionId_promotionStatus_idx" ON "project_requests"("promotionId", "promotionStatus");

-- CreateIndex
CREATE UNIQUE INDEX "project_requests_promotionId_promotionSequence_key" ON "project_requests"("promotionId", "promotionSequence");

-- AddForeignKey
ALTER TABLE "project_requests" ADD CONSTRAINT "project_requests_promotionId_fkey" FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_requests" ADD CONSTRAINT "project_requests_promotionTermsVersionId_fkey" FOREIGN KEY ("promotionTermsVersionId") REFERENCES "promotion_terms_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_promotionId_fkey" FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

