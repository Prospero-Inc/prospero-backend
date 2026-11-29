# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install                # install deps (Node 22, see package.json engines)
npm run start:dev          # dev server with watch mode (http://localhost:3000)
npm run build               # nest build
npm run start:prod          # run compiled dist/main

npm run lint                 # eslint --fix on src/apps/libs/test

npm run test                 # jest unit tests
npm run test:watch           # jest --watch
npm run test:cov             # jest with coverage
npm run test:e2e             # jest -c test/jest-e2e.json (Supertest e2e)

# single test file / single test name
npx jest src/module/salary/services/salary.service.spec.ts
npx jest -t "name of the test"

# Prisma
npx prisma generate          # regenerate client into node_modules/@prisma/client (default location)
npx prisma migrate dev       # create + apply a migration locally
npx prisma studio            # inspect the DB
npm run start:migrate:prod   # prisma migrate deploy && start:prod (used in production)
```

Jest's `rootDir` is `src`, but several files import via the `baseUrl`-relative style
(`import ... from 'src/...'`) that only `tsc` resolves by default — `package.json`'s `jest`
config adds `modulePaths: ["<rootDir>/.."]` so those imports also resolve under `ts-jest`. Keep
that in mind if a new spec fails with "Cannot find module 'src/...'".

Local Postgres/deploy is via `docker-compose.yml` (single `prospero` service, Doppler-driven env
vars, expects an external `prospero` Docker network). Secrets are managed through Doppler
(`DOPPLER_PROJECT`/`DOPPLER_ENVIRONMENT`/`DOPPLER_CONFIG`) rather than committed `.env` files —
see `.env.example` / `.env-template` for the variable names only (`SECRET` for JWT signing,
`DATABASE_URL`/`DIRECT_URL` for Postgres, `MAIL_*` for SMTP, `API_BASE_URL` /
`API_BASE_URL_RESET`).

## Architecture

NestJS modular monolith backing **Prospero**, a personal-finance / budgeting app. Postgres via
Prisma (`prisma/schema.prisma`, client generated to the default `node_modules/@prisma/client` —
`src/generated` is unrelated, it holds `nestjs-i18n`'s generated translation types).

### Domain model (`prisma/schema.prisma`)

- `User` — auth fields (`password`, `apiKey`, `enable2FA`/`twoFASecret`/`qr2FA` for TOTP,
  `activationToken`, `resetPasswordToken`), `isGoogleAccount` (legacy: nothing sets it — there is
  no Google login, only email/password), `termsVersion`/`termsAcceptedAt` (legal consent, see
  **legal and delete account** below), plus budget
  settings: `payFrequency` (`Biweekly` | `Monthly`) and `needsPercent`/`wantsPercent`/
  `savingsPercent` (must sum to 1, enforced in `UserService.updateProfile`).
- `Salary` (an income entry — despite the name, also used for one-off extra income) has a real
  `date` (the day it landed) and a `type` (`Payroll` | `Extra`). There is **no stored `Period`
  model** — periods are computed on the fly from `Payroll`-type `Salary.date`s, see
  `module/periods/period.util.ts`. `Distribution` (the old per-salary fixed/variable/savings
  breakdown) was removed along with the `Mes` enum — distribution is now computed per period, not
  stored per income entry.
- `Transaction` — `category` is the fixed `BudgetCategory` enum (`Necesidad` | `Deseo` |
  `Ahorro`, spec §4), not free text. `periodOverride` (`Previous` | `Current`, nullable) lets a
  transaction be manually pinned to a period other than the one its `date` would naturally
  resolve to (spec §3.4's "override manual").
- `FixedExpense` — recurring expense records, many-per-user (`userId` no longer `@unique`).
  `name` is the free-text label (e.g. "Renta"); `budgetCategory` is the same `BudgetCategory`
  enum as `Transaction.category`, used to attribute the expense to a distribution when paid.
  `dueDate` only carries meaning as a day-of-month (`getUTCDate()`) — see `fixed-expenses`
  below. `Transaction.fixedExpenseId` (nullable, `onDelete: SetNull`) links a transaction back
  to the fixed expense that generated it, without exposing that field on the public
  `POST /transactions` DTO.

**Row Level Security:** production Postgres is Supabase, which auto-exposes every `public` table
through its PostgREST API. Every migration that creates a table must also run
`ALTER TABLE "<table>" ENABLE ROW LEVEL SECURITY;` (no policies — the app's pooler role has
`BYPASSRLS`), or Supabase's Security Advisor flags it as publicly readable. See
`20261025000000_enable_rls_remaining_tables` for the ones that were missed.

### Modules (`src/module/`)

- **auth** — JWT (`@nestjs/jwt` + `jwt-strategy.ts`/`jwt-guard.ts`) for every protected endpoint
  in the app. `AuthService.login` returns a full `AccessTokenResponse` directly when 2FA is
  disabled, or `{ requires2FA, preAuthToken }` (a short-lived 5-minute JWT) when it's enabled;
  `POST /auth/login/verify-2fa` exchanges that pre-auth token + OTP for the real access token via
  `AuthService.verifyLoginTwoFactor`. TOTP 2FA itself uses `speakeasy`. **Every JWT carries a
  `typ` claim** (`TOKEN_TYPE` in `auth/types.ts`: `access` | `pre_auth` | `oauth_state`) because
  they all share `SECRET`: `JwtStrategy.validate` accepts only `access`, `verifyLoginTwoFactor`
  only `pre_auth`, Gmail's `completeOAuth` only `oauth_state` — without it a preAuthToken or a
  Gmail `state` worked as a session token (2FA bypass, fixed in Fase 0 of
  `../docs/plan-remediacion.md`, covered by `test/auth-token-types.e2e-spec.ts`). Any new JWT
  must declare its own `typ`. The Gmail OAuth flow is bound to the user who started it: Google
  redirects to the **frontend** (`GMAIL_OAUTH_REDIRECT_URI` = `<front>/api/gmail/callback`),
  which forwards `code`+`state` with that browser's session to `POST /gmail/oauth/complete`;
  `completeOAuth` rejects a state whose `userId` isn't the session's (`invalid_state`). `GET /auth/enable-2fa` returns 409 once 2FA is active (never
  re-sends the secret) and `POST /auth/disable-2fa` requires a valid TOTP code in `{ token }`.
  Access + refresh tokens (design doc: `../docs/auth-refresh-tokens.md`): the signed JWT
  `accessToken` (`{ email, userId }`, HS256 via `SECRET`) now expires in **15 minutes**
  (`ACCESS_TOKEN_TTL`/`ACCESS_TOKEN_TTL_SECONDS` in `auth.constants.ts`, wired into
  `AuthModule`'s `JwtModule.register`); `AccessTokenResponse` also returns
  `accessTokenExpiresIn` (seconds) plus a `refreshToken` — a random opaque 256-bit value
  (`crypto.randomBytes(32)`, **not** a JWT) good for **30 days**
  (`REFRESH_TOKEN_TTL_DAYS`). Only its SHA-256 hash is persisted, via the `RefreshToken` Prisma
  model + `RefreshTokenRepository` (`module/auth/repositories/`, following the same
  repository-over-`PrismaService` pattern as `transactions`/`fixed-expenses`) — the raw value is
  sent to the client once and never stored. `POST /auth/refresh` (`RefreshTokenDto`, no
  `JwtAuthGuard` since the access token may already be expired) rotates on every call: it revokes
  the presented refresh token (`revokedAt` + `replacedByTokenHash`) and issues a brand new
  access+refresh pair (revocation first, a conditional `updateMany`, so of two parallel
  refreshes with the same token only one gets a pair), so the client must always persist the newest refresh token. Presenting a
  refresh token that is already `revokedAt != null` is treated as reuse/theft and revokes *all* of
  that user's refresh tokens before responding 401. `POST /auth/logout` (`LogoutDto`, also no
  guard) revokes one token server-side and is idempotent (no error if it's unknown or already
  revoked). `GET`/`PATCH /auth/profile` use `JwtAuthGuard` + `UserService.findProfileById`/
  `updateProfile` (a Prisma `select` allowlist keeps secrets like `password`/`twoFASecret` out of
  the response — extend that `select`, don't just widen it, if the profile shape needs more
  fields). There is no API-key/service-to-service auth strategy anymore (the old `ApiKeyStrategy`
  decoded JWTs without verifying their signature — a real auth bypass — and was removed);
  `role-auth.guard.ts` was also removed as dead code (it referenced a `role` field that doesn't
  exist on `User`). App-wide rate limiting is `@nestjs/throttler`, wired as a global `APP_GUARD`
  in `app.module.ts` (60 req/min/IP default). The IP is the real client's: `main.ts` sets
  Express `trust proxy` to `TRUSTED_PROXIES` (`config/trust-proxy.ts`: loopback + private
  ranges, i.e. Caddy via the Docker gateway and the Next server on the `prospero` network,
  which forwards `X-Forwarded-For`); the port is published on `127.0.0.1` only. `POST
  /auth/login` also has `LoginEmailThrottleGuard` (5 attempts / 15 min per email, on the
  throttler's storage). Password-reset links store only the token's SHA-256 plus
  `resetPasswordExpiresAt` (60 min) and are burned atomically by
  `UserService.resetPasswordWithToken`. Signup and reset share `auth/password-policy.ts`. `signup`, `login`, `login/verify-2fa`,
  `request-reset-password`, and `reset-password/:token` override it with tighter per-route
  `@Throttle()` limits (3–5 req/min) — those are the ones that either send a real email or are
  brute-force targets, which is what actually costs money/risks abuse on a small instance.
  `POST /auth/refresh` gets a looser `@Throttle()` (10 req/min) since legitimate silent refreshes
  from an active client are frequent. `RefreshTokenCleanupScheduler` (daily 03:30) deletes expired
  tokens and those revoked more than 30 days ago (recent revoked ones stay for reuse detection).
  TOTP codes are single-use: `AuthService.acceptTotp` resolves the code's 30 s step
  (`verifyDelta`, ±1 step) and `UserService.consumeTotpStep` stores it in
  `User.twoFALastUsedStep` atomically; a step not newer than the stored one is rejected.
- **legal and delete account** (`auth`, design `../docs/architecture/legal-y-eliminar-cuenta.md`,
  ADRs 0003/0004). `LEGAL_VERSION` (`auth/legal.constants.ts`) is the one version of the privacy
  policy + terms; it **must equal** the front's `LEGAL_VERSION` in
  `prospero-front/src/components/legal/LegalDoc.tsx`. Signup requires `acceptTerms: true`
  (`@Equals(true)` on the raw body value) and stores `termsVersion = LEGAL_VERSION` +
  `termsAcceptedAt`. `GET /auth/profile` returns `needsTermsAcceptance` (`termsVersion !==
  LEGAL_VERSION`; the version itself isn't exposed) and `POST /auth/accept-terms` (204) records
  the current version — never one sent by the client. **Bumping `LEGAL_VERSION`** (whenever either
  text changes in the front; bump both) makes every user re-accept, and until they do: the Gmail
  cron skips them (`GmailConnectionRepository` filters `user.termsVersion = LEGAL_VERSION`) and
  `POST /gmail-sync/sync-now` and `POST /gmail/oauth/complete` answer 403 `termsNotAccepted`
  (`TermsAcceptedGuard`, after `JwtAuthGuard`). `POST /auth/delete-account` (POST, not DELETE —
  the front's HTTP client drops DELETE bodies; `DeleteAccountDto`) re-authenticates with `token`
  (TOTP) if 2FA is on — password alone isn't enough then — else `password`; neither on the
  account → 400 `passwordRequiredToDelete`, wrong → 401. Throttled 5/min per IP (`@Throttle`)
  and 5/15 min per user (`DeleteAccountUserThrottleGuard`, same storage as the login-email one).
  `AuthService.deleteAccount` takes the user's `gmail-sync:user:<id>` lease **before**
  re-authenticating (409 if a sync holds it, without burning the TOTP code), then
  `GmailOAuthService.disconnect` (revoke at Google, 10 s timeout `GMAIL_REVOKE_TIMEOUT_MS`; if
  Google doesn't confirm → 503 and nothing is deleted) and a single `prisma.user.delete`. Every
  relation to `User` is `onDelete: Cascade` (migration `20261129000001_user_relations_cascade`);
  `user/user-relations-cascade.spec.ts` reads Prisma's dmmf and fails CI if a new relation to
  `User` doesn't cascade — add it to a new model, or delete account breaks.
- **salary** (income) — `POST /salary` (create), `PATCH /salary/:id` (edit date/amount/type,
  ownership-checked), `GET /salary/distribute/preview` — all `JwtAuthGuard`-protected, scoped to `req.user.userId`.
  Distribution uses the **Strategy pattern** (`strategies/salary-distribution.strategy.ts`
  interface, `custom.strategy.ts` the only implementation now — `fifty-thirty-twenty.strategy.ts`
  was removed as redundant once `CustomStrategy` is always built from the user's own
  `needsPercent`/`wantsPercent`/`savingsPercent`). `SalaryService` no longer holds strategy as
  instance state (that was a request-concurrency hazard on a singleton provider) — callers pass
  the strategy into `distributeSalaryPreview(amount, strategy)` directly.
- **periods** (`src/module/periods/`) — the spec's core feature: budget periods anchored to real
  paycheck dates instead of the calendar. **No `Period` table** — `period.util.ts` computes
  period boundaries on the fly from a user's `Payroll`-type `Salary` dates
  (`computePeriods`/`resolvePeriodForDate`/`resolveTransactionPeriod`/`estimateNextPaymentDate`,
  all pure functions, unit-tested in `period.util.spec.ts`). Because nothing is stored,
  editing/adding a payroll date automatically "moves" transactions between periods on the next
  read — there's no explicit reassignment code anywhere. Rows are grouped with
  `assignToPeriods` (binary search over the period starts, same override rules as
  `resolveTransactionPeriod`) — never filter rows once per period, that was O(P²·T).
  `listPeriods` reads the whole history (it totals every period; `recentTransactions` only for the
  open one); `/periods/current`, `/periods/transactions` and `/periods/salary` build the periods
  from the Payroll dates alone and read only the target period's date range **plus every
  transaction with a `periodOverride`** (`includeOverridden`), since an overridden row can count
  toward a period its date isn't in. `/periods/month` reads only that month.
  **Timezone note:** all date math here uses hand-rolled UTC helpers, not `date-fns`'s
  `startOfDay`/`addDays`/`addMonths`/`differenceInCalendarDays` — those operate in the process's
  local timezone, which would make period boundaries (and day counts) depend on server TZ. Don't
  reintroduce plain date-fns calls into this file for date-only (no time-of-day) arithmetic.
  "Today" for `daysElapsed`/`estimatedDaysRemaining` is `resolveLocalDate(now, APP_TIME_ZONE)`
  from `src/lib/dates/local-date.ts`.
- **transactions** — real CRUD: `TransactionsController` (`JwtAuthGuard` on the whole
  controller) exposes `POST/GET /transactions` and `PATCH/DELETE /transactions/:id`, backed by
  `TransactionsRepository` (Prisma) and `TransactionsService`. Every read/write is scoped to
  `req.user.userId`; `update`/`remove` look the row up by `(id, userId)` first and throw
  `NotFoundException` if it isn't the caller's, so one user can never touch another's rows.
  `TransactionsService.create` takes a `CreateTransactionInput` (the public DTO plus an optional
  `fixedExpenseId`) rather than `CreateTransactionDto` directly — only internal callers (`
  fixed-expenses`) can set that field; the global `whitelist: true` `ValidationPipe` rejects it
  on the public `POST /transactions` body.
- **fixed-expenses** (`src/module/fixed-expenses/`) — CRUD for `FixedExpense` plus
  `POST /fixed-expenses/:id/pay`, calqued on `transactions`' Controller → Service → Repository
  layering. Deliberately does **not** touch `periods.service.ts` or duplicate its aggregation:
  paying a fixed expense just creates a normal `Transaction` (via `TransactionsService.create`,
  with `fixedExpenseId` set) tagged with the fixed expense's `budgetCategory`, so it flows
  through the exact same period/dashboard math every other transaction does.
  `occurrence.util.ts`'s `resolveOccurrenceDate(dueDate, referenceDate)` is the key piece: a
  `FixedExpense.dueDate` only means "day of the month" (e.g. the 9th) — the function rebuilds
  that day-of-month in the month containing `referenceDate` (clamped to that month's length),
  so a bill due the 9th and one due the 18th always land on their own date regardless of which
  day the user actually clicks "pay" on. A fixed expense's cycle is the **calendar month of its
  occurrence**, not a payroll period (the last period is open-ended, so future occurrences would
  fall in it next to past payments). `pay()` uses this to find the current cycle's occurrence
  date, checks whether a `Transaction` with that `fixedExpenseId` is dated in the same UTC year
  and month (`ConflictException`/409 if so, to catch double-pay clicks), and otherwise creates
  one dated at the occurrence — not at "today". A P2002 from a concurrent pay answers the same
  409 body (only effective once a unique `(fixed_expense_id, date)` index exists, still pending). `GET /fixed-expenses` reuses the identical
  computation to annotate each item with `paidThisCycle: boolean`, so the frontend never
  reimplements occurrence logic. `FixedExpenseReminderScheduler` (daily, 6:00 a. m.
  `America/El_Salvador`, under the scheduler lock) sends one notification per user for the
  unpaid fixed expenses with `reminder`, grouped as due tomorrow (`resolveOccurrenceDate(due,
  today+1)` is tomorrow, checked against tomorrow's month, so a bill due the 1st reminds on the
  previous month's last day), due today, and overdue (this month's occurrence already passed;
  repeated every morning until paid or the month rolls over; never for an occurrence before the
  expense's local `createdAt` day). Tomorrow wins over overdue for the
  same bill. A reminder with only overdue bills is push-only (`pushOnly`, no daily email). Text has names only, never amounts (lock screen), Spanish only. A user's failure
  doesn't stop the rest, and `NotificationLog` (`metadata.day`, or `occurrence` on pre-2026-11-29
  rows) caps it at one reminder per user per day. It only reminds: nothing creates a
  `Transaction` on its own. `CreateFixedExpenseDto.reminder` is required (the front sends it).
- **merchant-rules** (`src/module/merchant-rules/`) — learned per-user `MerchantRule`
  (`merchantKey` → `BudgetCategory`). `normalizeMerchantKey` (lowercase, no accents, no branch
  numbers like `#123`/`suc 4`/digits, punctuation → space, collapsed spaces; empty key is never
  stored). No domain dependencies. Learning happens only in `TransactionsService.update`: a PATCH
  that sets `category` on a row with a `description` upserts the rule (any source: confirming in
  the review queue, editing). Creating a manual expense never learns (co-founder decision), and
  Gmail rows from Banco Agrícola (`NON_LEARNABLE_PARSER_KEYS`, its description is a field blob)
  are skipped; BAC's description is the merchant, so it learns. The PATCH body may carry
  `rememberMerchant: false` ("Recordar para este comercio" unchecked; default true, never
  persisted, raw booleans only since the global pipe's implicit conversion would turn any string
  into `true`) to confirm without learning. Best effort: a failure is logged, never fails the
  PATCH.
- **wallet-cards** (`src/module/wallet-cards/`) — `WalletCard` = an Apple Wallet card by the exact
  name iPhone Shortcuts sends (`@@unique([userId, name])`), with `defaultCategory` (null = by
  merchant) and an optional own `financialInstitutionId`. JWT CRUD at `/wallet-cards`
  (409 on duplicated name, 404 on another user's card/institution). `findOrCreateByName`
  auto-registers unknown cards with `defaultCategory: null` and `configuredAt: null`; responses
  expose `isNew` (= `configuredAt == null`, the "Nueva" tag). `configuredAt` is set by a manual
  `POST` and by any `PATCH` that includes `defaultCategory` (null = "Según el comercio" counts).
  `Transaction.walletCardId` (SetNull) records which card paid a Shortcuts purchase; every
  transaction response (`GET /transactions`, PATCH, POST, DELETE) carries
  `walletCard: { id, name } | null`.
- **shortcuts** (`src/module/shortcuts/`) — the iPhone Shortcuts "Transaction" automation
  (Apple Pay). `ShortcutToken`s (`prs_` + base64url of 32 random bytes; only the SHA-256 hex is
  stored, shown once) are managed with the normal JWT at `POST/GET /shortcuts/tokens` and
  `POST /shortcuts/tokens/:id/revoke`; `GET /shortcuts/status` (JWT) returns
  `{ lastTransaction: { id, description, amount, date, createdAt } | null }`, the latest
  `source: Shortcut` row by `createdAt` (the "Funcionando" state). `POST /shortcuts/transactions` is **not** behind
  `JwtAuthGuard`: `ShortcutTokenGuard` accepts only an unrevoked `prs_` token with the
  `shortcut:transactions` scope (a JWT gets 401 there, and a `prs_` token gets 401 everywhere
  else). `ShortcutTokenThrottleGuard` limits 30 req/min per token on the throttler storage (same
  approach as `LoginEmailThrottleGuard`, not a `ThrottlerGuard` subclass, so the global 60/min/IP
  stays untouched and still bounds made-up tokens). The service parses the amount leniently
  (`parse-amount.util.ts` documents the comma/dot rule), stores the date as El Salvador wall clock
  in UTC fields (same convention as the Gmail parsers), auto-registers the card, skips duplicates
  (Shortcut double fire < 2 min; Manual same amount same day; Gmail ±1 cent ±1 day, confirming
  the Gmail row with the resolved category if it is still in review), then classifies by
  MerchantRule > card default; otherwise creates it `category: null`, `PendingReview` (same
  review queue as Gmail) with `Transaction.suggestedCategory`. Responses are `{ message, status,
  transactionId }` with a Spanish `message` (`src/i18n/*/shortcut.json`, always `lang: 'es'`).
  `MovementSource` now has `Shortcut`. In the other direction, gmail-sync's `handleExpense`
  checks `DuplicateDetectorService.findShortcutDuplicate` (±1 cent, ±1 day) first and records
  the email as `PossibleDuplicate` with `resolvedAt` already set (silent, no badge, not counted
  for the notification).
- **reconciliation** (`src/module/reconciliation/`, design `../docs/architecture/cuadrar-con-banco.md`,
  ADR 0002) — "Cuadrar con el banco", per bolsa: Necesidad = BAC, Deseo = Agrícola (Ahorro is out of
  v1). `BalanceCheckpoint` (integer cents only, RLS) stores the real available balance the user typed;
  each bolsa's latest one (by `countedThrough`, El Salvador wall clock in UTC fields via
  `toElSalvadorWallClock`, now in `src/lib/dates/local-date.ts`) is its base. `reconciliation.util.ts`
  (pure, cents): expected = base + Σ `distributeIncomeByCategory([salary])` rounded **per payment** −
  that category's transactions, over rows **dated** in `(countedThrough, now]` (`periodOverride`
  ignored, uncategorized rows count in no bolsa), plus the hint filters. `GET /reconciliation` (bases,
  since-base breakdown, `currentPeriodRemaining` from `PeriodsService.getCurrentPeriodSummary` —
  read-only, `periods.service.ts` untouched —, hints, last 10 checkpoints), `POST
  /reconciliation/checkpoints` (`{ necesidad?, deseo? }`, at least one; raw JSON numbers only, 2
  decimals, 0–10 M; the server computes expected and one shared cut, rows in one `$transaction`; it
  never creates a movement) and `DELETE /reconciliation/checkpoints/:id` (`(id, userId)`, else 404;
  the previous base comes back). Email hints (`ProcessedEmailsService.summarizeUnconverted`) compare
  `processedAt` with the base's real `createdAt`, not the wall-clock cut. Never log balances.
- **user** — user CRUD/service backing auth (registration, profile, budget settings).
- **mail** — `@nestjs-modules/mailer` + `hbs` templates (`module/mail/templates`) for
  activation and password-reset emails; the reset link points at the separate
  `prosper-change-password` app via `API_BASE_URL_RESET`.
- **notifications** (`src/module/notifications/`) — channel-agnostic dispatcher
  (`NotificationsService`) over `NotificationProvider`s: `MailNotificationProvider` (Email) and
  `PushNotificationProvider` (standard **Web Push with VAPID** via the `web-push` npm package —
  no Firebase). Business callers (`GmailSyncScheduler`, once per sync pass via
  `notifyGmailReviewPending`, and `notifyGmailDisconnected` when a user's sync throws
  `GmailConnectionRevokedError` — once per disconnection, since the cron only iterates
  `Connected`; not sent from `sync-now`) build a `NotificationPayload` and never touch providers. Channel
  selection, not fan-out: channels are tried in `CHANNEL_PRIORITY` order (Push, then Email);
  the first one that is enabled in `NotificationPreference` for that type (`CHANNEL_TOGGLES`,
  e.g. `gmailReviewPushEnabled`/`gmailReviewEmailEnabled`; `GmailDisconnected` has no push
  toggle — always on — and its email fallback honors `gmailReviewEmailEnabled`), eligible (`canDeliver`: VAPID
  configured + ≥1 `PushSubscription`) and delivers wins — so push replaces email, and email is
  the fallback when push is off/unsubscribed/fails on every device. `PushNotificationProvider`
  sends `{ title, body, url, tag }` (url = `payload.ctaPath`, relative to the frontend origin)
  to every subscription of the user, TTL 24h, deletes subscriptions answering 404/410, and
  throws if no device accepted it. One `NotificationLog` row per delivered notification
  (channel that won); nothing ever throws back to the caller. Endpoints: `GET/PATCH
  /notifications/preferences`, `GET /notifications/push/vapid-public-key` (no auth),
  `POST /notifications/push/subscriptions` (upsert by `endpoint`, reassigns to the current user)
  and `POST /notifications/push/unsubscribe` (POST, not DELETE — the front's HTTP client drops
  DELETE bodies). `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`/`VAPID_SUBJECT` are optional:
  `VapidConfigService` disables push with one boot warning when missing/invalid.
- **i18n** — `nestjs-i18n`, locale JSON under `src/i18n/{en,es}` for both validation and
  exception messages; Swagger operation summaries in the codebase are written in Spanish.
- **errors** — `PrismaExceptionFilter` (`module/prisma-exception.filter.ts`, global, next to
  the i18n validation filter) maps Prisma errors nobody handled: P2025 → 404, P2002 → 409,
  P2003 on a `user_id` FK → 401 with a warn log (a write from a user deleted while their access
  token is still alive, up to 15 min), anything else → logged 500. Explicit `HttpException`s keep their own bodies.

### Product spec vs. current implementation

See `../docs/spec.md`. Auth, the salary/profile IDORs, transactions CRUD, dynamic periods
(spec §3), configurable budget percentages (spec §4) and fixed expenses (multi-row per user,
paid-into-a-transaction), Gmail bank-email ingestion (`gmail`, `gmail-sync`, `review-queue`),
legal consent and account deletion are now implemented — see the modules above. Frontend is
wired to all of it (`prospero-front/CLAUDE.md`). What's still genuinely missing:
- Push notifications exist for Gmail review-pending, Gmail disconnected and fixed-expense
  reminders (see **notifications** and **fixed-expenses** above); budget threshold alerts
  (spec §8) are not built. The frontend service worker/opt-in UI lives in `prospero-front`.

Confirm with the co-founder before building any of the still-missing items — treat them as
separate planned phases, not something to start opportunistically.

### Money in cents (D3, in progress)

Amounts are moving from `Float` units to integer cents (`../docs/plan-remediacion.md`, D3,
expand → migrate → contract). **Current phase: double write.** `Transaction`, `Salary`,
`FixedExpense` have `amountCents`, `ProcessedEmail` has `parsedAmountCents` (nullable).
`PrismaService` registers a `$use` middleware (`module/money/money-columns.ts`'s `withCents`)
that mirrors every write of the Float column into its cents twin — no repository sets cents by
hand, and a write it can't mirror (`increment`…) throws. `toCents` (`module/money/to-cents.util.ts`)
matches the SQL `ROUND(amount::numeric * 100)`. `MoneyIntegrityScheduler` (daily 04:15) backfills
cents left NULL by an older container and logs mismatches; those must stay at zero for a week
before reads switch to cents (next phase), and the Float columns are dropped after that. **Reads
still use the Float columns.**

### Scheduled jobs

`ScheduleModule.forRoot()` lives in `AppModule`. Every `@Cron` runs inside
`SchedulerLockService.runExclusive(name, ttl, job)` (`module/scheduler-lock`): a lease row in
`scheduler_locks` (atomic `INSERT … ON CONFLICT … WHERE locked_until < NOW()`), not a Postgres
advisory lock — production uses a transaction-mode pooler where session locks don't hold. Jobs:
Gmail sync (hourly at minute 5, off the 06:00 reminders; 3 accounts in parallel via `mapWithConcurrency`), refresh-token cleanup,
money integrity. Each Gmail connection's sync (cron or `POST /gmail-sync/sync-now`) also runs
under a per-user lease `gmail-sync:user:<id>`, and a Gmail expense is created in one
`$transaction` with its `ProcessedEmail` (the unique `(userId, gmailMessageId)` rolls a
concurrent duplicate back).

### Health and deploy

`GET /api/health` (`module/health`, unthrottled, public) answers 200 only if Postgres responds
to `SELECT 1`, else 503. `docker-compose.yml`'s healthcheck probes it with Node's `fetch` (the
slim image has no curl). The deploy job deploys the image tagged with the commit SHA
(`IMAGE_TAG`, never `latest`), tags the running image as `:rollback` first, runs
`docker compose up -d --wait` (no `down`) and, if the new container never turns healthy, brings
`:rollback` back up. Migrations run before the swap, so they must stay backwards compatible
(expand → migrate → contract) for a rollback to be safe.

### Config

`src/config/config.provider.ts` + `src/config/model/config.ts` validate env vars with `joi`
rather than reading `process.env` ad hoc — extend the Joi schema when adding a new env var.
