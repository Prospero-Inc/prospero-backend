import { Prisma } from '@prisma/client';

/**
 * Delete account is a single `prisma.user.delete` (ADR 0004): it only works
 * if every relation to User cascades. A new table without it breaks CI here
 * instead of account deletion in production.
 */
describe('relations to User', () => {
  const relationsToUser = Prisma.dmmf.datamodel.models.flatMap((model) =>
    model.fields
      .filter(
        (field) =>
          field.kind === 'object' &&
          field.type === 'User' &&
          field.relationFromFields?.length,
      )
      .map((field) => ({
        relation: `${model.name}.${field.name}`,
        onDelete: field.relationOnDelete,
      })),
  );

  it('finds the relations', () => {
    expect(relationsToUser.length).toBeGreaterThanOrEqual(14);
  });

  it.each(relationsToUser)('$relation cascades on delete', ({ onDelete }) => {
    expect(onDelete).toBe('Cascade');
  });
});
