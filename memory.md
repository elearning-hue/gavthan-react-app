# Project Memory — Gavthan Billing

Branch: `pre-launch-hardening` (base `main` @ `6550ce1`). Web + parallel Capacitor Android app share the same `src/` and one Supabase project.

## New decisions
- **Dark mode = neutral slate + cool indigo accent (`#8aa4ff`); NO orange in dark.** Light keeps the terracotta brand (`#b45309`). Added `--primary-rgb` token.
- **Failed-login lockout is PER USER (email-keyed)**, not per device — 3 fails → 1h. Client `gv_lf:<email>`/`gv_ll:<email>` + server `mh_login_attempts`.
- **Bill numbers allocated by atomic `next_bill_no()` RPC** + unique index on `mh_customers.bill_no`; unsettled bills show no INV number.
- **WhatsApp bill = formatted TEXT to customer's number** (reverted the JPEG/Web-Share approach).
- **KOT & Bill use a confirmation modal** with bottom Cancel/Print; KOT modal renders the real kitchen ticket (items + all timestamps + ×N).
- **Google Translate (Marathi) = cookie + reload toggle**; proper nouns/data tagged `translate="no"`.
- Login is theme-adaptive, framed 480px like the dashboard.
- App icon = new gradient-bowl SVG favicon.
- Full site re-theme deferred (ui-ux-pro-max skill installed); the last "polish" push was reverted on request.
- Capacitor wrapper commit `7f941e1` stays OUT of web `main` → belongs in the Android repo.

## Completed tasks
- Security/data-integrity audit remediation + RLS **client port**: settle→RPC, `fetchAllRows()` pagination, HistoryTab hooks fix + `ErrorBoundary`, 30s role/active recheck, role/active via `user-admin` Edge Fn, first-login under RLS, restore hardening, discount/adjustment clamps, local dates, strict UPI, `+91` phone, SetupScreen RLS-disable stripped.
- `SECURITY-LOGIN-RATELIMIT.sql` (server login lock) added.
- Login redesign + per-user lockout; neutral/indigo dark theme; adaptive login; favicon.
- Google Translate Marathi toggle; KOT ticket modal + timestamps; Bill bottom buttons (top Print removed); WhatsApp text share.
- Docs: README rewrite, `ANDROID-SYNC.md`, `DESIGN_CHANGES.md`, `BILL-NUMBERING-REVIEW.md` (uncommitted).
- Already on `main` (`6550ce1`): admin order visibility, dark-mode CURRENT-ORDER contrast.

## Pending work
- Run `SECURITY-MIGRATION.sql` + `SECURITY-LOGIN-RATELIMIT.sql` in Supabase (shared DB).
- Add `set-role` / `set-active` actions to the `user-admin` Edge Function.
- Seed bootstrap admin row via SQL (client can no longer self-provision under RLS).
- Android: build from this branch, `npx cap sync android`, regenerate native launcher icon from the SVG.
- Install caveman plugin via `claude plugin marketplace add/install` in a normal terminal + restart (fails from inside a session).
- Bill-numbering fixes from review: config writers clobber `lastBillNo`; remove dead `previewBillNo`; surface 0-row settle updates.
- Verify translate/KOT/lockout on a real logged-in device (sandbox blocks the Google script; session was lost).
- Open PR for `pre-launch-hardening`; decide on optional bolder revamp.

## Completed 2026-11-18 (PR #18, on main)
- Shared UPI QR upload + QR on bills / thermal; mobile sign-in default with email toggle; admin set mobile / set password in Users tab. Adds `qrcode`, `jsqr`.

## Bugs found
- **RLS disabled in shipped SQL** → anon key = full read/write; all role gating was client-side. (Fixed via migration + client port.)
- **Bill numbering non-atomic + no double-settle guard** → duplicate/burned invoice numbers. (Fixed.)
- **HistoryTab conditional hooks** → full white-screen crash when role resolves after login. (Fixed + ErrorBoundary.)
- **1000-row PostgREST cap** → silent truncation of History/revenue/backups. (Fixed: pagination.)
- **Deactivated/deleted user kept access** mid-session. (Fixed: 30s recheck.)
- **Login lockout was device-wide** on shared POS. (Fixed: per-email.)
- **GT mangled proper nouns + toggle needed multiple clicks.** (Fixed: `translate="no"` + cookie/reload.)
- **Discount/adjustment unclamped** → negative totals settle. (Fixed.)
- **UTC dates near midnight IST** wrong. (Fixed: local dates.)
- **Settled bill stamped with the order's date instead of the settle time** when an order was opened one day and settled after midnight (bill 171: opened 15 Nov 8:07 PM, settled 16 Nov 12:19 AM). `settle()` treated "order date is not today" as backdated. (Fixed 2026-11-16, uncommitted on `pre-launch-hardening`: backdated = `date` on an earlier day than `created_at`; everything else gets the settle moment. Same rule as the Android app. Rows already stamped wrong are not corrected.)
- **OPEN:** config writers (`saveUpiId`/`saveSessionTimeout`/`saveDriveInterval`/restore) upsert the whole `mh_config` blob and can rewind `lastBillNo`, racing the atomic RPC.

## Do-not-break rules
- UPI QR is shared with the Android app as TEXT in `mh_config.data.upiQrText` (`upi://pay…`, validated by `validUpiQr`). Never store or print a resized picture: bills and the thermal printer redraw it from the text (`src/upi-qr.js`; whole-pixel / whole-dot modules, 4-module border). No "Amount" line in the payment block.
- Login opens on mobile number + password (`phone-login` Edge Function → refresh token → `supa.auth.refreshSession`), with an email toggle. Both paths end in `finishAuth` (active-account check).
- Mobile numbers and admin-set passwords go only through `user-admin` (`set-phone`, `set-password`); the database refuses direct writes to `mh_users.phone`.
- `settled_at` is the official bill date/time: the settle moment, except for an order backdated at creation (`date` earlier day than `created_at`). Never test "date is not today".

## Architectural changes
- Privileged `mh_users` ops routed through the `user-admin` Edge Function; DB now has RLS + policies + a role/active/email guard trigger.
- Bill-number allocation moved server-side (`next_bill_no()` + unique index) — client no longer owns the counter increment.
- App wrapped in an `ErrorBoundary`; session role/active polled (30s) as a mid-session kill switch.
- Reads paginated via `fetchAllRows()`.
- Theme = token-driven, dark uses a neutral-slate/indigo palette (`--primary-rgb` added).
- i18n via the Google website-translate widget, driven by the `googtrans` cookie.
- Two SQL migration files live in the repo (`SECURITY-MIGRATION.sql` already run; `SECURITY-LOGIN-RATELIMIT.sql` new).
