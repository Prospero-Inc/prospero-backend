import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UserService } from './user.service';
import { CreateUserDTO } from './dto/create-user.dto';
import { PrismaService } from '../prisma.service';
import { MailService } from '../mail/mail.service';
import { LEGAL_VERSION } from '../auth/legal.constants';

describe('UserService (legal consent)', () => {
  let prisma: {
    user: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
  };
  let mail: { sendVerificationUsers: jest.Mock };
  let service: UserService;

  const signup: CreateUserDTO = {
    firstName: 'Ana',
    lastName: 'Martínez',
    email: 'ana@example.com',
    usernName: 'ana',
    password: 'Str0ng-Passw0rd',
    acceptTerms: true,
  };

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    mail = { sendVerificationUsers: jest.fn().mockResolvedValue(undefined) };
    service = new UserService(
      prisma as unknown as PrismaService,
      mail as unknown as MailService,
    );
  });

  describe('CreateUserDTO.acceptTerms', () => {
    const errorsFor = async (body: Record<string, unknown>) =>
      (
        await validate(
          plainToInstance(CreateUserDTO, body, {
            enableImplicitConversion: true,
          }),
        )
      ).map((error) => error.property);

    it.each([
      ['missing', undefined],
      ['false', false],
      ['the string "true"', 'true'],
      ['the string "false"', 'false'],
    ])('rejects acceptTerms %s', async (_label, acceptTerms) => {
      expect(await errorsFor({ ...signup, acceptTerms })).toContain(
        'acceptTerms',
      );
    });

    it('accepts acceptTerms true', async () => {
      expect(await errorsFor({ ...signup })).toEqual([]);
    });
  });

  describe('create', () => {
    it('stores the current legal version and the acceptance date', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      const before = Date.now();

      await service.create(signup);

      const { data } = prisma.user.create.mock.calls[0][0];
      expect(data.termsVersion).toBe(LEGAL_VERSION);
      expect(data.termsAcceptedAt).toBeInstanceOf(Date);
      expect(data.termsAcceptedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(data).not.toHaveProperty('acceptTerms');
    });

    it('answers the same for an existing email without touching its row', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 9, isActive: true });

      await expect(service.create(signup)).resolves.toEqual({
        message: 'User created successfully',
      });
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('findProfileById', () => {
    it.each([
      [null, true],
      ['2020-01-01', true],
      [LEGAL_VERSION, false],
    ])(
      'termsVersion %p gives needsTermsAcceptance %p',
      async (termsVersion, needsTermsAcceptance) => {
        prisma.user.findUnique.mockResolvedValue({ id: 1, termsVersion });

        const profile = await service.findProfileById(1);

        expect(profile).toEqual({ id: 1, needsTermsAcceptance });
      },
    );
  });

  describe('acceptTerms', () => {
    it('stores the current version, not one from the client', async () => {
      await service.acceptTerms(4);

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 4 },
        data: {
          termsVersion: LEGAL_VERSION,
          termsAcceptedAt: expect.any(Date),
        },
      });
    });
  });
});
