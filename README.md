# CLIENTFLOW

CLIENTFLOW is a studio-management web app for independent barbershops, salons and tattoo studios.

## Current MVP
- Email/password registration and sign-in
- Private studio workspace with PostgreSQL-backed records and sessions
- Client book with search, deletion and per-client appointment history
- Appointment list plus a weekly calendar view
- Public booking-request page for each studio (requests require studio confirmation; no instant booking or payment)
- Appointment creation, request confirmation, completion and cancellation
- Service menu and cancellation waitlist
- CSV export for client and appointment records
- Owner-managed team accounts with manager and staff roles
- Role permissions: owners manage billing and team access; managers can manage services and the waitlist; staff can manage clients and appointments
- Dashboard counts and monthly completed-service revenue

## Public booking
Each studio receives a public URL at `/book/<studio-slug>`. Add at least one service before sharing the link. Customers submit a preferred date/time and contact details; the request appears in the studio's appointment list and must be confirmed by the studio. The form does not take payment, guarantee availability, or send automated email/SMS confirmations.

## Deploy on Render
1. Create a PostgreSQL database in the same Render workspace.
2. Create a Node web service from this repository, branch `main`.
3. Build command: `npm install`; start command: `npm start`; health check: `/api/health`.
4. Add environment variables:
   - `DATABASE_URL`: Render internal database URL
   - `SESSION_SECRET`: a long random secret
   - `NODE_ENV`: `production`
5. For Shopify checkout, also configure the Shopify store domain, webhook signing secret and checkout signing secret; test the complete paid-order webhook flow before relying on automatic plan activation.

## Important
This is an evolving MVP, not yet a fully audited production SaaS. Automated email/SMS reminders, Google Calendar sync, automated customer notifications, full subscription billing, audit logs, backups and a production security review are not included. Do not promise instant confirmed bookings or automated reminders.
