-- Cuadrar con el banco (docs/architecture/cuadrar-con-banco.md).
-- Expand-only: a new table, so the previous image keeps working if the
-- deploy rolls back.

-- CreateTable
CREATE TABLE "balance_checkpoints" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "category" "BudgetCategory" NOT NULL,
    "balance_cents" INTEGER NOT NULL,
    "expected_cents" INTEGER,
    "counted_through" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "balance_checkpoints_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "balance_checkpoints_user_id_category_counted_through_idx" ON "balance_checkpoints"("user_id", "category", "counted_through");

-- AddForeignKey
ALTER TABLE "balance_checkpoints" ADD CONSTRAINT "balance_checkpoints_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Supabase exposes every public table through PostgREST: enable RLS (no
-- policies; the app pooler role has BYPASSRLS), see
-- 20261025000000_enable_rls_remaining_tables.
ALTER TABLE "balance_checkpoints" ENABLE ROW LEVEL SECURITY;
