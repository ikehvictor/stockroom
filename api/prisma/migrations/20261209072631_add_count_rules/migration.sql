-- AlterTable
ALTER TABLE "count" ADD COLUMN     "rejected_at" TIMESTAMP(3),
ADD COLUMN     "rejected_by" TEXT,
ADD COLUMN     "rejection_reason" TEXT;

-- AlterTable
ALTER TABLE "count_line" ADD COLUMN     "grade" "StockGrade" NOT NULL DEFAULT 'GOOD';

-- AlterTable
ALTER TABLE "transfer_line" ADD COLUMN     "grade" "StockGrade" NOT NULL DEFAULT 'GOOD';

-- AddForeignKey
ALTER TABLE "count" ADD CONSTRAINT "count_rejected_by_company_id_fkey" FOREIGN KEY ("rejected_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;
