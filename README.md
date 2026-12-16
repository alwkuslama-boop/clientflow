# CLIENTFLOW

CLIENTFLOW is a studio-management web app for barbershops, salons and tattoo studios.

## Current MVP
- Email/password registration and sign-in
- Private studio workspace
- Client book (add/list/delete)
- Appointment creation, completion and cancellation
- Dashboard counts and monthly completed-service revenue
- PostgreSQL-backed records and sessions

## Deploy on Render
1. Create a PostgreSQL database in the same Render workspace.
2. Create a Node web service from this repository, branch `main`.
3. Build command: `npm install`; start command: `npm start`; health check: `/api/health`.
4. Add environment variables:
   - `DATABASE_URL`: Render internal database URL
   - `SESSION_SECRET`: a long random secret
   - `NODE_ENV`: `production`
5. Deploy and test registration, login, clients and appointments.

## Important
This is the first functional MVP, not yet a complete paid SaaS. Stripe/Shopify subscription enforcement, staff roles, automated reminders, exports, cancellation waitlist, audit logs, backups and production security review still need implementation. Do not collect customer payments until subscription entitlements and webhook handling are implemented and tested.
