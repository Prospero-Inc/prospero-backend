-- Legal consent (docs/architecture/legal-y-eliminar-cuenta.md, ADR 0003).
-- Expand-only: nullable columns, the previous image ignores them on rollback.

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "terms_accepted_at" TIMESTAMP(3),
ADD COLUMN     "terms_version" TEXT;
