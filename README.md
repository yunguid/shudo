# Shudo

Shudo is a coach in your pocket for iPhone. Shudo — an old-school, witty strength
coach — texts you through the day inside the app (and on the lock screen), reacts
to everything you log, knows your bio and goals, finds snacks near you, builds and
tracks your training plan, and keeps a daily physique-photo and weight log.
Meal logging stays voice-first: say or snap what you ate and get a streamed
breakdown with calories and macros.

The app has three tabs — **Today** (the day's coach thread under a pinned macro
header, with meals, workouts and check-ins inline), **Body** (daily check-in,
bulk meter, weight trend, physique log and compare, weekly recaps) and **Train**
(training plan, today's session, PRs) — plus one "Tell Shudo anything" capture
bar on every tab.

## Repository

- `shudo/` — SwiftUI iPhone app
- `shudoTests/` and `shudoUITests/` — native tests
- `shudo-web/` — read-only Next.js desktop companion and public auth/policy pages
- `supabase/migrations/` — PostgreSQL schema, RLS, queues, quotas, and RPCs
- `supabase/functions/` — authenticated Edge Functions
- `scripts/verify-release.zsh` — complete local release gate
- `scripts/verify-ios-release.zsh` — iPhone metadata and Release-build gate
- `scripts/install-ios-device.zsh` — guarded signed install for Luke's iPhone
- `docs/ios-release-readiness.md` — Apple/TestFlight handoff checklist
- `docs/morning-handoff.md` — minimal owner inputs for the friends beta

## Product flow

1. Create an account in the iPhone app with email/password or a configured
   Apple/Google provider.
2. Describe goals by voice or text, review the proposed profile and daily targets,
   and edit anything before saving.
3. Log a meal with voice, photos, text, or any combination. A stable request ID
   makes retries idempotent, and the saved entry continues processing if the app
   backgrounds.
4. Review daily totals against the target effective on that date. Add context to
   a completed meal to re-estimate it without losing the prior valid result if
   the update fails.
5. Use Settings for profile/target changes, the adherence heatmap, weekly
   insights, password recovery, and account deletion.

The web app signs existing users in and provides a larger read-only history. New
email/password accounts are created in the native app so every user completes
the short onboarding flow.

## Architecture and privacy boundaries

- Supabase Auth, PostgreSQL, private Storage, RLS, and Edge Functions provide the
  backend. The active hosted project is `shudo-2`.
- Every AI workload runs on Anthropic through one shared client
  (`supabase/functions/_shared/claude.ts`): Claude Sonnet 5.5 for meal and
  workout analysis, chat, checkpoint texts and nearby-food research; Claude Opus
  5.5 for the weekly review, training plans and physique reviews; Claude Fable 5.1
  for the nightly day digest and memory upkeep. Structured outputs are schema
  constrained; web-search calls finish through a strict submit tool.
- Voice is transcribed on the iPhone (iOS 26 SpeechAnalyzer); audio never leaves
  the device and the server rejects uploaded audio.
- The coach texts as local notifications scheduled from server-written
  `coach_messages`; daily server work rides the existing daily cron through
  `generate_weekly_summaries` → `coach_tick`.
- Anthropic and Supabase service credentials stay server-side. The apps contain
  only the public Supabase project URL and publishable key.
- Every user-owned row is isolated by RLS. Server-only RPCs are revoked from
  browser roles and invoked by authenticated Edge Functions.
- Capture, onboarding, correction, and weekly work use durable claims, leases,
  idempotency keys, bounded inputs, per-user quotas, and fenced retries.
- Legacy raw audio is detached and queued for deletion. Photos and meal records
  remain until their meal or account is deleted; physique photos stay in a private
  bucket and are only sent to Claude when physique review is switched on.
- Account deletion removes the user's private Storage objects first, then
  deletes the Auth user so owned database rows cascade in one transaction.

Nutrition output is an estimate, not medical advice. Shudo does not diagnose,
treat, or provide allergy or emergency guidance.

## Local development

Requirements:

- Xcode at `/Applications/Xcode.app`
- Node.js 24.x
- Deno 2.x
- PostgreSQL 17 client/server tools
- Supabase CLI
- Vercel CLI for web deployment verification

Web:

```bash
cd shudo-web
cp .env.example .env.local
npm ci
npm run dev
```

Populate only the two public values in `.env.local` for browser development.
Never place an Anthropic key, service-role key, OAuth secret, or maintenance secret
in a `NEXT_PUBLIC_` variable.

Native:

```bash
open shudo.xcodeproj
```

Select the `shudo` scheme and an iPhone simulator or a trusted registered iPhone.
The app’s public backend configuration lives in `shudo/AppConfig.swift`.

Local Edge Functions copy `supabase/functions/.env.example` to an ignored env
file and receive standard Supabase URL/keys from the local runtime.

## Required hosted secrets

Supabase Edge Function secrets:

```dotenv
SHUDO_AI_PROVIDER=gemini
GEMINI_API_KEY=...
ANTHROPIC_API_KEY=...
OPENAI_API_KEY=...
SHUDO_CLEANUP_SECRET=...
SHUDO_WEEKLY_SECRET=...
```

`SHUDO_AI_PROVIDER=gemini` runs meals, workouts, the coach and every review on
Gemini 4 Neon (`_shared/gemini.ts`). Set it to `anthropic` to go back to Claude;
no redeploy is needed. Voice transcription uses OpenAI on both.

Vercel server-only environment variables:

```dotenv
CRON_SECRET=...
SHUDO_CLEANUP_SECRET=...
SHUDO_WEEKLY_SECRET=...
```

Generate three different high-entropy maintenance values of at least 32
characters. `CRON_SECRET` protects the Vercel route; the route forwards each
distinct Shudo secret only to its matching Supabase function.

Store all three as Vercel `sensitive` production-only variables. Vercel does not
allow sensitive values to be read back: the release wrapper validates their
project-local inventory, rotates `CRON_SECRET` from owner-only temporary
material on each applied release, and treats the authorized runtime smoke as
the proof that the opaque cleanup and weekly values still match Supabase. If a
deployment fails after rotation, re-run the applied release; the existing live
deployment remains unchanged.

Vercel browser variables:

```dotenv
NEXT_PUBLIC_SUPABASE_URL=https://PROJECT_REF.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

## Auth providers and email

Email confirmation and password recovery require a custom SMTP provider before
friends are invited. Google and Apple buttons are driven by live Supabase Auth
settings and remain hidden until their provider is actually enabled, so an
unfinished provider cannot create a dead sign-in path.

The initial friend beta uses an exact-email allowlist enforced by Supabase's
Free-plan Before User Created hook. Only the audited primary account is seeded;
historical Auth rows are not implicitly admitted. Add a friend's normalized
email to `public.beta_signup_allowlist` before they create an email/password or
social account; uninvited signups fail closed without consuming shared AI
capacity.

Use the guarded no-Keychain invite helper instead of pasting ad hoc SQL:

```bash
scripts/manage-beta-invite.zsh list
scripts/manage-beta-invite.zsh add friend@example.com "Friend beta"
scripts/manage-beta-invite.zsh add friend@example.com "Friend beta" --apply
scripts/manage-beta-invite.zsh disable friend@example.com --apply
```

Every mutation is a dry run unless `--apply` is present. The helper pins the
production project, uses fixed parameterized queries, re-reads the row after a
write, and reads the same owner-only token file as the deployment tooling.

After that migration is live, inspect and apply only Shudo's owned hosted Auth
fields with the prompt-free Management API helper:

```bash
# Read-only: GET live Auth settings and print a redacted field-by-field plan.
scripts/configure-supabase-auth.zsh

# Enable email signup/recovery plus the friends-beta admission hook.
scripts/configure-supabase-auth.zsh --apply

# Opt in only after the corresponding credentials are exported locally.
scripts/configure-supabase-auth.zsh --google --apply
scripts/configure-supabase-auth.zsh --smtp --apply
```

Google uses `SHUDO_GOOGLE_CLIENT_ID` and `SHUDO_GOOGLE_CLIENT_SECRET`. SMTP uses
the six `SHUDO_SMTP_*` variables documented by `--help`. Secrets are redacted;
the helper stores only non-secret, mode-`600` before/plan/after snapshots. It
launches the pinned Node runtime with a clean environment and does not change
Apple or any unrelated hosted Auth setting.

Production URLs:

- Site: `https://shudo.yng.sh`
- OAuth callback: `https://shudo.yng.sh/auth/callback`
- Password recovery: `https://shudo.yng.sh/reset-password`
- Native callback: `shudo://auth/callback`

Keep the Vercel hostname redirects as a fallback. Sign in with Apple also needs
the permanent App ID capability and Apple-side provider credentials before the
Xcode entitlement is added.

## Database and Edge deployment

Use the guarded release wrapper from the linked repository root. It is pinned to
Supabase CLI `2.109.1`, reads a mode-`600` file token into the environment, and
never asks macOS Keychain for credentials:

```bash
# One time: browser verification that never touches macOS Keychain.
scripts/login-supabase-no-keyring.zsh

# Inspect the exact migration plan without applying schema or data migrations.
scripts/deploy-supabase-production.zsh

# Apply the verified migrations, hosted Auth gate, and verified functions.
scripts/deploy-supabase-production.zsh --apply
```

The authenticated group is `create_entry`, `correct_entry`, `delete_entry`,
`delete_account`, `process_entry`, `onboard_profile`, `reanalyze_entry`, and
`resume_entry`. Only `drain_storage_cleanup` and `generate_weekly_summaries`
disable gateway JWT verification because they enforce dedicated server secrets.
Migration `20260722224247_add_private_profile_photos.sql` adds the nullable
profile photo path plus a private, 2 MB JPEG-only `profile-photos` bucket with
owner-scoped Storage policies. Deploy that migration and the updated
`delete_account` function in the same release so account deletion also removes
profile photos. It needs no new environment variable and does not rewrite
existing profiles or meal data.
The wrapper pins the exact CLI binary, releases only committed Supabase inputs
from an immutable Git snapshot, applies and re-reads the exact friends-beta Auth
hook, deploys one function at a time, never uses `--prune`, verifies JWT
settings, and runs database advisors. Use only disposable accounts for hosted
release tests; never mutate Luke’s real meal history.

## Scheduled maintenance and free-tier behavior

Vercel calls `/api/cron/keepalive` once daily. The route:

- authenticates Vercel with `CRON_SECRET`;
- drains pending private Storage cleanup with `SHUDO_CLEANUP_SECRET`; and
- idempotently generates due weekly summaries with `SHUDO_WEEKLY_SECRET`.

Storage cleanup also drains inline after captures, deletes, and processing, so
the daily run is only the fallback. Don't add a pg_cron caller: it needs a
Vault copy of `SHUDO_CLEANUP_SECRET` that nothing keeps in sync. The one created
by hand in July was rejected with 401 every 15 minutes until migration
`20261017220125_remove_storage_cleanup_cron_job.sql` removed it.

The external request also keeps a legitimately used Supabase Free project from
sitting completely idle. It is operational maintenance, not a guarantee against
provider policy changes. The initial app should remain within the Free plan for
a small friend group, but usage and Anthropic spend still need monitoring (`private.ai_provider_calls`
records every call's tokens and cost).

## Testing philosophy

Unit tests are kept to a minimum. Add one only for a high-impact invariant:
data or money loss, correction idempotency, or a guard that once broke
production. Don't add tests that pin copy, layout or colors, and delete ones
that do when the design deliberately changes. UI is verified with a
warnings-as-errors build plus simulator screenshots of the
`-shudoPolishPreview` screens; run a single targeted UI test only when a
gesture changed, not the whole suite.

## Release verification

Run the complete gate from the repository root:

```bash
scripts/verify-release.zsh
```

The deploy script refuses the wrong linked project, unexpected or modified
migrations, unapproved functions, insecure token-file permissions, missing
functions, a missing hosted signup hook, and incorrect JWT verification
settings. It never prints the access token or places it in command arguments.

`verify-release.zsh` verifies immutable migration hashes, the prompt-free Auth
tooling tests, clean diffs, web tests/lint/typecheck/production build/audit,
safe Vercel upload contents from a disposable `shudo-web` snapshot, Deno
format/lint/check/tests, fresh and restored PostgreSQL shapes, and native
unit/UI tests with compiler warnings treated as errors. The Vercel check pulls
the hosted project settings into the disposable snapshot and fails unless they
still match the current standalone project-root layout. The focused unsigned
device Release check is:

```bash
scripts/verify-ios-release.zsh
```

Before promotion, additionally verify the hosted migration/function inventory,
Supabase security advisors, custom-domain policy/reset pages, cron unauthorized
and authorized responses, email confirmation/recovery, provider sign-in, meal
capture, correction rollback, onboarding, weekly generation, and account deletion
with disposable users.

Direct installation works with the registered development device and profile:

```bash
scripts/install-ios-device.zsh
```

The installer unlocks only the dedicated owner-only Shudo signing keychain,
builds the Release, installs and launches it, verifies the phone's reported
version, and removes only its own temporary build directory. TestFlight and
public distribution require an active Apple Developer
Program team, Apple Distribution signing, an App Store Connect record, completed
privacy/listing details, and a verified physical-iPhone archive.

## Deployment policy

- For a completed Shudo implementation or fix, run the relevant checks, commit
  the coherent change, reconcile an advanced `main` safely, and push directly
  to `origin/main` without force. Do not stop at an uncommitted local fix or
  ask whether to deliver it after the requested work is verified.
- Deliver only affected production artifacts. Deploy Supabase/backend inputs
  only when they changed; for iOS changes, install the verified app in place on
  Luke's connected iPhone under the existing production bundle identifier so
  its app container and user data remain intact.
- Never purchase or enroll, change credentials or security settings, accept
  agreements, revoke signing assets, force-push, delete the installed app, or
  reset production/on-device data without an explicit owner decision. If safe
  delivery remains blocked after reasonable attempts, report the exact blocker
  and the smallest owner action needed.
- Production deployment does not require Vercel Git integration; the current
  project is intentionally deployed through the authenticated CLI from
  `shudo-web`. Connecting the monorepo later is optional and should include a
  deliberate Root Directory migration rather than silently changing the live
  project's build layout.
- Use `scripts/deploy-vercel-production.zsh` for a disposable immutable
  `shudo-web` production snapshot, and add `--apply` only after the Supabase
  release is live. The apply path verifies both public domains and performs an
  authorized maintenance-cron smoke without placing its bearer secret in
  process arguments.
- Never print, commit, or paste recovery codes, API keys, database passwords,
  OAuth secrets, service-role keys, or maintenance credentials into logs.
- Do not rewrite or delete historical migrations after they reach production.
- Take a private database backup before destructive production recovery.
- Keep the retired paused Supabase project intact until the replacement has been
  verified and a fresh backup exists.
