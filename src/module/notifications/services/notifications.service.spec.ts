import { Test, TestingModule } from '@nestjs/testing';
import { NotificationChannel, NotificationType } from '@prisma/client';
import {
  GMAIL_REVIEW_CTA_PATH,
  GMAIL_SETTINGS_CTA_PATH,
  NotificationsService,
} from './notifications.service';
import { NotificationPreferenceRepository } from '../repositories/notification-preference.repository';
import { NotificationLogRepository } from '../repositories/notification-log.repository';
import { UserService } from 'src/module/user/user.service';
import { NOTIFICATION_PROVIDERS } from '../notifications.types';

describe('NotificationsService', () => {
  let service: NotificationsService;
  let preferenceRepository: { findOrDefault: jest.Mock };
  let logRepository: { create: jest.Mock; findSentSince: jest.Mock };
  let userService: { findById: jest.Mock };
  let mailProvider: { channel: NotificationChannel; send: jest.Mock };
  let pushProvider: {
    channel: NotificationChannel;
    canDeliver: jest.Mock;
    send: jest.Mock;
  };

  const user = { id: 5, email: 'user@example.com', username: 'user' } as any;

  const allEnabled = {
    gmailReviewEmailEnabled: true,
    gmailReviewPushEnabled: true,
    budgetAlertEmailEnabled: true,
    fixedExpenseReminderEnabled: true,
  };

  const buildService = async (providers: unknown[]) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        {
          provide: NotificationPreferenceRepository,
          useValue: preferenceRepository,
        },
        { provide: NotificationLogRepository, useValue: logRepository },
        { provide: UserService, useValue: userService },
        { provide: NOTIFICATION_PROVIDERS, useValue: providers },
      ],
    }).compile();
    return module.get<NotificationsService>(NotificationsService);
  };

  beforeEach(async () => {
    preferenceRepository = {
      findOrDefault: jest.fn().mockResolvedValue({ ...allEnabled }),
    };
    logRepository = {
      create: jest.fn().mockResolvedValue({ id: 1 }),
      findSentSince: jest.fn().mockResolvedValue([]),
    };
    userService = { findById: jest.fn().mockResolvedValue(user) };
    mailProvider = {
      channel: NotificationChannel.Email,
      send: jest.fn().mockResolvedValue(undefined),
    };
    pushProvider = {
      channel: NotificationChannel.Push,
      canDeliver: jest.fn().mockResolvedValue(true),
      send: jest.fn().mockResolvedValue(undefined),
    };

    // Registration order deliberately mail-first: priority must come from
    // CHANNEL_PRIORITY, not array order.
    service = await buildService([mailProvider, pushProvider]);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('notifyGmailReviewPending', () => {
    it('does nothing when there is nothing pending', async () => {
      await service.notifyGmailReviewPending(5, 0);

      expect(preferenceRepository.findOrDefault).not.toHaveBeenCalled();
      expect(userService.findById).not.toHaveBeenCalled();
      expect(mailProvider.send).not.toHaveBeenCalled();
      expect(pushProvider.send).not.toHaveBeenCalled();
    });

    it('sends only push when push is eligible and delivers', async () => {
      await service.notifyGmailReviewPending(5, 2);

      expect(pushProvider.canDeliver).toHaveBeenCalledWith(user);
      expect(pushProvider.send).toHaveBeenCalledWith(
        user,
        expect.objectContaining({
          type: NotificationType.GmailReviewPending,
          subject: expect.stringContaining('2'),
          ctaPath: GMAIL_REVIEW_CTA_PATH,
        }),
      );
      expect(mailProvider.send).not.toHaveBeenCalled();
      expect(logRepository.create).toHaveBeenCalledTimes(1);
      expect(logRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 5,
          type: NotificationType.GmailReviewPending,
          channel: NotificationChannel.Push,
          metadata: { pendingCount: 2 },
        }),
      );
    });

    it('falls back to email when push fails on every device', async () => {
      pushProvider.send.mockRejectedValue(new Error('not delivered'));

      await service.notifyGmailReviewPending(5, 2);

      expect(pushProvider.send).toHaveBeenCalled();
      expect(mailProvider.send).toHaveBeenCalled();
      expect(logRepository.create).toHaveBeenCalledTimes(1);
      expect(logRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ channel: NotificationChannel.Email }),
      );
    });

    it('falls back to email when the user has no push subscriptions', async () => {
      pushProvider.canDeliver.mockResolvedValue(false);

      await service.notifyGmailReviewPending(5, 2);

      expect(pushProvider.send).not.toHaveBeenCalled();
      expect(mailProvider.send).toHaveBeenCalled();
      expect(logRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ channel: NotificationChannel.Email }),
      );
    });

    it('falls back to email when the eligibility check itself throws', async () => {
      pushProvider.canDeliver.mockRejectedValue(new Error('db down'));

      await service.notifyGmailReviewPending(5, 2);

      expect(pushProvider.send).not.toHaveBeenCalled();
      expect(mailProvider.send).toHaveBeenCalled();
    });

    it('uses email when the user disabled push for this type', async () => {
      preferenceRepository.findOrDefault.mockResolvedValue({
        ...allEnabled,
        gmailReviewPushEnabled: false,
      });

      await service.notifyGmailReviewPending(5, 2);

      expect(pushProvider.canDeliver).not.toHaveBeenCalled();
      expect(pushProvider.send).not.toHaveBeenCalled();
      expect(mailProvider.send).toHaveBeenCalled();
    });

    it('does not fall back to email when email is disabled', async () => {
      preferenceRepository.findOrDefault.mockResolvedValue({
        ...allEnabled,
        gmailReviewEmailEnabled: false,
      });
      pushProvider.send.mockRejectedValue(new Error('not delivered'));

      await service.notifyGmailReviewPending(5, 2);

      expect(pushProvider.send).toHaveBeenCalled();
      expect(mailProvider.send).not.toHaveBeenCalled();
      expect(logRepository.create).not.toHaveBeenCalled();
    });

    it('sends nothing when both channels are disabled', async () => {
      preferenceRepository.findOrDefault.mockResolvedValue({
        ...allEnabled,
        gmailReviewEmailEnabled: false,
        gmailReviewPushEnabled: false,
      });

      await service.notifyGmailReviewPending(5, 2);

      expect(userService.findById).not.toHaveBeenCalled();
      expect(pushProvider.canDeliver).not.toHaveBeenCalled();
      expect(pushProvider.send).not.toHaveBeenCalled();
      expect(mailProvider.send).not.toHaveBeenCalled();
      expect(logRepository.create).not.toHaveBeenCalled();
    });

    it('singularizes the subject when there is exactly one pending item', async () => {
      await service.notifyGmailReviewPending(5, 1);

      expect(pushProvider.send).toHaveBeenCalledWith(
        user,
        expect.objectContaining({ subject: expect.stringContaining('1') }),
      );
    });

    it('works with only the email provider registered', async () => {
      const emailOnly = await buildService([mailProvider]);

      await emailOnly.notifyGmailReviewPending(5, 2);

      expect(mailProvider.send).toHaveBeenCalled();
      expect(logRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ channel: NotificationChannel.Email }),
      );
    });

    it('swallows a failure of every channel instead of re-throwing', async () => {
      pushProvider.send.mockRejectedValue(new Error('push down'));
      mailProvider.send.mockRejectedValue(new Error('smtp down'));

      await expect(
        service.notifyGmailReviewPending(5, 2),
      ).resolves.toBeUndefined();
      expect(logRepository.create).not.toHaveBeenCalled();
    });

    it('swallows preference/user lookup failures', async () => {
      userService.findById.mockRejectedValue(new Error('no user'));

      await expect(
        service.notifyGmailReviewPending(5, 2),
      ).resolves.toBeUndefined();

      preferenceRepository.findOrDefault.mockRejectedValue(new Error('db'));
      await expect(
        service.notifyGmailReviewPending(5, 2),
      ).resolves.toBeUndefined();
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('does not fall back (double-notify) when only the audit log write fails', async () => {
      logRepository.create.mockRejectedValue(new Error('db down'));

      await expect(
        service.notifyGmailReviewPending(5, 2),
      ).resolves.toBeUndefined();
      expect(pushProvider.send).toHaveBeenCalledTimes(1);
      expect(mailProvider.send).not.toHaveBeenCalled();
    });
  });

  describe('notifyFixedExpensesDue', () => {
    const today = new Date('2026-11-30T00:00:00.000Z');
    const luz = { id: 1, name: 'Luz', amount: 40.5 };
    const agua = { id: 2, name: 'Agua', amount: 12 };
    const internet = { id: 3, name: 'Internet', amount: 35 };
    const renta = { id: 4, name: 'Renta', amount: 300 };
    const none = { dueToday: [], dueTomorrow: [], overdue: [] };

    const sentPayload = () => pushProvider.send.mock.calls[0][1];

    it.each([
      [{ ...none, dueToday: [luz] }, 'Luz vence hoy'],
      [{ ...none, dueTomorrow: [luz] }, 'Luz vence mañana'],
      [{ ...none, overdue: [luz] }, 'Luz está vencido'],
    ])('names a single bill by its state', async (reminders, subject) => {
      await service.notifyFixedExpensesDue(5, today, reminders);

      expect(pushProvider.send).toHaveBeenCalledWith(
        user,
        expect.objectContaining({
          type: NotificationType.FixedExpenseReminder,
          subject,
          body: 'Márcalo como pagado en Gastos fijos cuando lo pagues.',
          ctaPath: '/fixed-expenses',
        }),
      );
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('never emails a reminder that only has overdue bills', async () => {
      pushProvider.canDeliver.mockResolvedValue(false);

      await service.notifyFixedExpensesDue(5, today, {
        ...none,
        overdue: [renta],
      });

      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('emails as fallback when a bill is due today', async () => {
      pushProvider.canDeliver.mockResolvedValue(false);

      await service.notifyFixedExpensesDue(5, today, {
        ...none,
        dueToday: [luz],
        overdue: [renta],
      });

      expect(mailProvider.send).toHaveBeenCalledTimes(1);
    });

    it('sends one notification grouping several bills by state', async () => {
      await service.notifyFixedExpensesDue(5, today, {
        dueToday: [luz, agua],
        dueTomorrow: [internet],
        overdue: [renta],
      });

      expect(pushProvider.send).toHaveBeenCalledTimes(1);
      expect(sentPayload()).toEqual(
        expect.objectContaining({
          subject: '4 gastos fijos por pagar',
          body: 'Hoy: Luz, Agua. Mañana: Internet. Vencidos: Renta. Márcalos como pagados en Gastos fijos cuando los pagues.',
        }),
      );
    });

    it('omits empty groups', async () => {
      await service.notifyFixedExpensesDue(5, today, {
        ...none,
        dueTomorrow: [internet, agua],
      });

      expect(sentPayload().body).toBe(
        'Mañana: Internet, Agua. Márcalos como pagados en Gastos fijos cuando los pagues.',
      );
    });

    it('never shows amounts on the lock screen', async () => {
      await service.notifyFixedExpensesDue(5, today, {
        dueToday: [luz],
        dueTomorrow: [agua],
        overdue: [renta],
      });

      const { subject, body } = sentPayload();
      expect(`${subject} ${body}`).not.toMatch(/\$|\d+\.\d{2}|300/);
    });

    it('sends nothing when there is nothing to remind', async () => {
      await service.notifyFixedExpensesDue(5, today, none);

      expect(pushProvider.send).not.toHaveBeenCalled();
      expect(logRepository.findSentSince).not.toHaveBeenCalled();
    });

    it('sends at most one reminder per day', async () => {
      logRepository.findSentSince.mockResolvedValue([
        {
          metadata: {
            day: '2026-11-30',
            dueToday: [1],
            dueTomorrow: [],
            overdue: [],
          },
        },
      ]);

      await service.notifyFixedExpensesDue(5, today, {
        ...none,
        dueTomorrow: [internet],
      });

      expect(pushProvider.send).not.toHaveBeenCalled();
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it("counts an old-format log (occurrence) as today's send", async () => {
      logRepository.findSentSince.mockResolvedValue([
        { metadata: { occurrence: '2026-11-30', fixedExpenseIds: [1] } },
      ]);

      await service.notifyFixedExpensesDue(5, today, {
        ...none,
        dueToday: [luz],
      });

      expect(pushProvider.send).not.toHaveBeenCalled();
    });

    it.each([[null], [{}], [{ fixedExpenseIds: [1] }]])(
      'does not treat a log with metadata %j as sent today',
      async (metadata) => {
        logRepository.findSentSince.mockResolvedValue([{ metadata }]);

        await service.notifyFixedExpensesDue(5, today, {
          ...none,
          dueToday: [luz],
        });

        expect(pushProvider.send).toHaveBeenCalledTimes(1);
      },
    );

    it("ignores yesterday's send, old format or new", async () => {
      logRepository.findSentSince.mockResolvedValue([
        { metadata: { occurrence: '2026-11-29', fixedExpenseIds: [1] } },
        { metadata: { day: '2026-11-29', dueToday: [], dueTomorrow: [1] } },
        { metadata: null },
      ]);

      await service.notifyFixedExpensesDue(5, today, {
        ...none,
        dueToday: [luz],
      });

      expect(pushProvider.send).toHaveBeenCalledTimes(1);
    });

    it('records what it sent, keyed by day', async () => {
      await service.notifyFixedExpensesDue(5, today, {
        dueToday: [luz],
        dueTomorrow: [internet],
        overdue: [renta],
      });

      expect(logRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.FixedExpenseReminder,
          metadata: {
            day: '2026-11-30',
            dueToday: [1],
            dueTomorrow: [3],
            overdue: [4],
          },
        }),
      );
    });

    it('sends nothing on any channel when reminders are off', async () => {
      preferenceRepository.findOrDefault.mockResolvedValue({
        ...allEnabled,
        fixedExpenseReminderEnabled: false,
      });

      await service.notifyFixedExpensesDue(5, today, {
        ...none,
        dueToday: [luz],
      });

      expect(pushProvider.send).not.toHaveBeenCalled();
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('falls back to email only if the email fallback is on', async () => {
      pushProvider.canDeliver.mockResolvedValue(false);
      const reminders = { ...none, dueToday: [luz] };

      await service.notifyFixedExpensesDue(5, today, reminders);
      expect(mailProvider.send).toHaveBeenCalledTimes(1);

      mailProvider.send.mockClear();
      preferenceRepository.findOrDefault.mockResolvedValue({
        ...allEnabled,
        gmailReviewEmailEnabled: false,
      });

      await service.notifyFixedExpensesDue(5, today, reminders);
      expect(mailProvider.send).not.toHaveBeenCalled();
    });
  });

  describe('notifyGmailDisconnected', () => {
    const noToggles = {
      gmailReviewEmailEnabled: false,
      gmailReviewPushEnabled: false,
      budgetAlertEmailEnabled: false,
      fixedExpenseReminderEnabled: false,
    };

    it('sends push linking to the Gmail settings screen', async () => {
      await service.notifyGmailDisconnected(5);

      expect(pushProvider.send).toHaveBeenCalledWith(
        user,
        expect.objectContaining({
          type: NotificationType.GmailDisconnected,
          subject: 'Gmail se desconectó',
          ctaLabel: 'Reconectar Gmail',
          ctaPath: GMAIL_SETTINGS_CTA_PATH,
        }),
      );
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('sends push even with every toggle off: it has no switch', async () => {
      preferenceRepository.findOrDefault.mockResolvedValue(noToggles);

      await service.notifyGmailDisconnected(5);

      expect(pushProvider.send).toHaveBeenCalledTimes(1);
    });

    it('falls back to email only if the email fallback is on', async () => {
      pushProvider.canDeliver.mockResolvedValue(false);
      preferenceRepository.findOrDefault.mockResolvedValue({
        ...noToggles,
        gmailReviewEmailEnabled: true,
      });

      await service.notifyGmailDisconnected(5);
      expect(mailProvider.send).toHaveBeenCalledTimes(1);

      mailProvider.send.mockClear();
      preferenceRepository.findOrDefault.mockResolvedValue(noToggles);

      await service.notifyGmailDisconnected(5);
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('falls back to email when push fails and logs the winning channel', async () => {
      pushProvider.send.mockRejectedValue(new Error('push down'));

      await service.notifyGmailDisconnected(5);

      expect(mailProvider.send).toHaveBeenCalledTimes(1);
      expect(logRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 5,
          type: NotificationType.GmailDisconnected,
          channel: NotificationChannel.Email,
        }),
      );
    });

    it('sends nothing more when push fails and email fallback is off', async () => {
      pushProvider.send.mockRejectedValue(new Error('push down'));
      preferenceRepository.findOrDefault.mockResolvedValue(noToggles);

      await expect(service.notifyGmailDisconnected(5)).resolves.toBeUndefined();

      expect(mailProvider.send).not.toHaveBeenCalled();
      expect(logRepository.create).not.toHaveBeenCalled();
    });
  });
});
