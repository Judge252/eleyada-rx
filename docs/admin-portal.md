# Private administration

The application uses the same username sign-in for doctors and administrators. Admin access comes from a separate database mapping of a confirmed Supabase Auth user ID to a named account. An Auth identity already assigned to a doctor or pharmacist cannot use the portal as an administrator.

## Bootstrap two named accounts

1. Obtain approval for the target project and deployment. Apply the additive migration through the normal reviewed migration process before enabling the portal.
2. In the approved project's Supabase Auth dashboard, create two individually named, confirmed Auth identities using distinct usernames. Use the same reserved address mapping as the application, for example `owner-name@prescribers.clinic-rx.invalid`. If `RX_LOGIN_EMAIL_DOMAIN` is configured on the app, use that domain. Give each person their own password through a private handover. Keep public signup disabled.
3. Verify each Auth UUID and exact email in the dashboard. Run [bootstrap.sql](../scripts/admin/bootstrap.sql) through an approved administrative PostgreSQL connection with psql variables `first_id`, `first_email`, `first_name`, `second_id`, `second_email`, and `second_name`. The transaction validates both identities before adding either mapping. Passwords are absent from the script and its arguments.
4. Set `RX_SUPABASE_AUTH_SECRET` as a server-only environment secret in the app. Use an `sb_secret_` key for the same Supabase project. The key serves Auth user creation and password changes. The app uses each admin's authenticated session for database operations.
5. Sign in separately at `/login`. Each name should appear in `/admin`.

## Doctor onboarding and support

Use **Add doctor**, then type a clinic name or choose an existing one from the suggestions. A new name creates a clinic and assigns the doctor in one transaction. The temporary password is returned once in the action response. If handover is interrupted after the profile was created, use **Reset password** on the existing profile. If the profile was never mapped, retry onboarding with the same username. The doctor must use the temporary password at `/login`, choose a new password, and sign in again. A reset, deactivation or reactivation invalidates earlier clinical sessions. Active approved doctors can prescribe at their assigned active clinic without a subscription.

Reference lookup accepts the prescription UUID, the older RX1 reference, or the six-digit code together with the exact patient ID. The list masks IDs. Sensitive lookups use form posts and store only the fact that a filter was used. Opening the document records the admin and prescription ID. Printing the opened document uses the existing browser print action. The administration timeline joins existing clinical audit events to new admin events and dispensing records. Anonymous portal actor names are self-reported pharmacy labels. Older records may have gaps in actor attribution, profile edits, license snapshots, and item-level dispensing.

## Dr. Amin's license

The prepared [guarded update](../scripts/admin/set-amin-license.sql) sets `1204990` on the existing profile only. After approval, verify the Auth UUID, exact username and login domain, and clinic UUID against the approved project. Use the UUID of the named admin who authorizes the change. Supply those as `doctor_id`, `username`, `login_domain`, `clinic_id`, and `admin_id` to psql. A mismatch or a different existing number causes rollback. The update is audited and applies to future issuance. Earlier prescriptions retain any license captured at issuance.

## Supabase backups

An available database restore point can recover database rows and history as of that point, including prescriptions, fills, account and clinic mappings, audit rows, and license snapshots. Records created after the restore point may need separate recovery. A full recovery should verify Auth identities and Vault-backed reference recovery alongside the clinical rows. A partial database dump may omit managed schemas, and cross-project recovery requires compatible Vault root and Auth configuration. Storage object contents and the app's environment secrets require separate recovery. [Supabase database backups](https://supabase.com/docs/guides/platform/backups) · [Project recovery notes](phase-4b-activation.md)

The prior project inspection documented an empty managed-backup list and PITR disabled at the time. Current availability requires an approved check of Database → Backups. Supabase daily backup retention depends on plan and PITR is a separate capability. Restore through authorized Supabase operations, preferably into an approved isolated target for verification. The admin portal has no restore action. [Recorded inspection](phase-4b-activation-package.md) · [Supabase database backups](https://supabase.com/docs/guides/platform/backups)


## Local verification

Run `node --test tests/database/admin-ops.test.mjs tests/database/admin-browser.test.mjs` with local PostgreSQL test dependencies, PostgREST, and Chromium installed. The browser test uses a disposable Auth adapter with real PostgreSQL and PostgREST. It does not use hosted Supabase. The existing `npm run test:postgrest:setup` command installs the local PostgREST test binary when needed.
