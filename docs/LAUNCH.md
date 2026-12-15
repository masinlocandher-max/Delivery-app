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

## Assigned production domain
- Public origin: https://pahaliw.masinloc-zambales.com
- Customer: https://pahaliw.masinloc-zambales.com/customer/
- Business: https://pahaliw.masinloc-zambales.com/merchant/
- Rider: https://pahaliw.masinloc-zambales.com/rider/
- Staff: https://pahaliw.masinloc-zambales.com/admin/
- PayMongo webhook: https://pahaliw.masinloc-zambales.com/webhooks/paymongo
- Registrar and authoritative DNS: GoDaddy. Create only the pahaliw DNS record(s) specified by the selected hosting service; do not change apex records or nameservers. Verify ownership, HTTPS and the live app before enabling ordering.
- Deploy a single Node 22.13+ service with persistent storage and backups; do not deploy the SQLite database to an ephemeral filesystem. Keep HATID_ACCEPT_ORDERS=0 until all payment and operational release gates pass. Configure PUBLIC_URL to the origin above in the hosting environment.
- The Masinloc Connect website and mobile app should link to this hostname after the production health and acceptance checks pass.

## Customer experience implementation
The root is the guest storefront; /customer/ remains a compatible checkout return route. Merchant, rider and staff URLs are not linked from customer navigation. Public read-only catalog endpoints expose active stores and available products, not account/owner IDs. Ordering is authenticated and prepaid only. Customer sign-up records acceptance of draft policy version 2026-12-16-draft; replace with approved final policies and collect renewed consent before commercial launch. Cart uses local storage and is restricted to one store per order, matching the existing backend. Product/store visuals use neutral category icons rather than fabricated photos or merchants. The mockup's promo codes, favorites, multi-store checkout and specific payment brands are not implemented promises. Separate hostnames for partner portals are not configured yet.

## Pahaliw Special Request
A customer can draft an unlisted-store purchase or pickup/delivery request; authentication is required to submit. Operations confirms goods, exact pickup/dropoff pins, supplier availability and payment arrangements, then creates a quote within the customer's item budget. Quotes expire in 30 minutes. No dispatch until provider payment verification. Internal pickup records remain outside the marketplace; special instructions are visible to assigned riders. Supplier payment must be arranged by operations without rider cash advances; settlement and actual refunds are externally reconciled. Enable HATID_ACCEPT_SPECIAL_REQUESTS=1 only after manual quote staffing, restricted-goods screening, service-area verification, supplier funding and end-to-end QA. HATID_ACCEPT_ORDERS remains the independent payment gate. This initial release does not implement attachments, automatic shopping-price negotiation, multi-stop errands or automated payouts.
