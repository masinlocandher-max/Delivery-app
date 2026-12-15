# Hatid prepaid-only release gate

No COD. Customers pay through PayMongo Hosted Checkout; orders are created only after the server retrieves a matching paid payment in PHP, for the exact amount and checkout reference. Browser redirects alone cannot approve an order. Payment confirmation is idempotent.

## Required configuration
Use a persistent SQLite volume and a single Node 22.13+ server behind HTTPS. Set NODE_ENV=production, APP_SECRET (32+ random characters), ADMIN_EMAIL, ADMIN_PASSWORD (16+ characters on first startup), DB_PATH, PUBLIC_URL, PAYMONGO_SECRET_KEY, PAYMONGO_WEBHOOK_SECRET, PAYMONGO_METHODS (default qrph; enable only activated channels), HATID_ACCEPT_ORDERS=1 only after testing. No demo data in production. Register checkout_session.payment.paid at /webhooks/paymongo. Never put keys in Git.

## Release blockers
- Verify sandbox checkout, webhook signature, exact amount, duplicates, expiration, cancellation, and live small-value payment.
- Implement refund/cancellation reconciliation and settlement process before opening real orders; configure an approved merchant/platform payment account. Review fees and who pays them.
- Verify merchant/rider documents and contracts manually; require privacy notice, consent, support contact, service rules and local regulatory clearance.
- Verify GPS on real phones, protect session handling, add monitoring and backups, and run security/functional tests. No launch until these gates pass.

API tests now use a mocked payment provider (not real funds). The admin settlements API records external reconciliation references; it does not transfer or refund money. Use GET /api/admin/settlements and POST /api/admin/settlements/:id/reconcile only after externally confirming actual transfers or refunds. Do not mistake source changes for a verified deployment.

## Masinloc Connect integration
Hatid is a service under Masinloc Connect, powered by SENZ. Branding uses the canonical public website's locked tokens and the existing mobile app's icon, not a new visual identity. The mobile app has an older ivory palette; use the website palette for Hatid per the supplied tricolor reference. All routes use the same identity. The Connect website and app must link to the verified hosted Hatid URL only after payment and deployment gates pass. This release still uses independent Hatid authentication and SQLite; shared Supabase identity and transactional data migration require a separate architecture review and implementation. No user data is transferred between systems by this branding change.
