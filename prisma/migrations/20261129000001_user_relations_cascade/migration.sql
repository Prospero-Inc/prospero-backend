-- Delete account (docs/architecture/legal-y-eliminar-cuenta.md, ADR 0004):
-- the last three RESTRICT relations to users become CASCADE, so one
-- DELETE FROM users removes everything. Rollback-safe: it only changes what
-- deleting a user does, and the previous image never deletes users.
-- Drop + add in one ALTER per table, so there is never a moment without FK.

ALTER TABLE "transactions" DROP CONSTRAINT "transactions_user_id_fkey",
  ADD CONSTRAINT "transactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "fixed_expenses" DROP CONSTRAINT "fixed_expenses_user_id_fkey",
  ADD CONSTRAINT "fixed_expenses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "salaries" DROP CONSTRAINT "salaries_user_id_fkey",
  ADD CONSTRAINT "salaries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
