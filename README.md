# Bloom Direct Orders

Mobile-first PWA for capturing direct customer orders and quotes at Pakkoutis Nurseries. Backed by the existing bloom-crm Postgres tables via the existing API.

Production: https://orders.smartquotations.eu

## Stack

- Vite + React + TypeScript
- Tailwind CSS + iOS-style primitives ported from bloom-crm
- React Router · TanStack Query · sonner
- vite-plugin-pwa (Workbox) · Sentry
- Vitest · React Testing Library · Playwright

## Quick start (local)

```sh
git clone <this-repo>
cd bloom-direct-orders
npm install
cp .env.example .env.local        # set VITE_API_BASE_URL (and optionally VITE_SENTRY_DSN)
npm run dev                       # http://localhost:5174
```

The PWA expects a bloom-crm API running on `VITE_API_BASE_URL`. For local development this is typically `http://localhost:4000` (start the bloom-crm side with `npm run start:api`).

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Vite dev server on port 5174 |
| `npm run build` | Production build → `dist/` |
| `npm run preview` | Preview built bundle locally |
| `npm run test` | Vitest watch mode |
| `npm run test:run` | Vitest single run |
| `npm run lint` | TypeScript check |
| `npm run e2e` | Playwright E2E (iPhone 13 viewport, requires running bloom-crm API + `TEST_EMAIL` / `TEST_PASSWORD` env vars) |

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `VITE_API_BASE_URL` | yes | bloom-crm API base URL |
| `VITE_SENTRY_DSN` | optional | Sentry DSN (omit to disable) |

## Backend prerequisites in bloom-crm

This PWA assumes the following changes have been applied to `bloom-crm/server/index.mjs` (separate commits in the bloom-crm repo, not yet pushed to remote):

- CORS allowlist includes `https://orders.smartquotations.eu` and `http://localhost:5174`.
- `POST /api/auth/login` accepts a `rememberMe` flag in the body; JWT expiry varies (1 day default, 60 days when `rememberMe: true`).
- `PATCH /api/orders/:id` exists and accepts `{ status?, notes?, delivery_date? }`.
- `POST /api/direct-orders` exists and accepts `{ order: { customer_id, delivery_date?, notes?, status? }, lines: [{ variant_id, qty, unit_price, description?, discount_pct?, vat_rate?, line_no? }] }`, generating `id` and `order_number` server-side and inserting `orders` + `order_lines` atomically.

See `docs/backend-audit.md` for the audit that drove these decisions.

## Deployment

Static files are served by nginx on the same VPS as bloom-crm.

### One-time setup on the VPS

```sh
sudo mkdir -p /var/www/direct-orders
sudo chown -R deploy:deploy /var/www/direct-orders
sudo cp nginx/orders.smartquotations.eu.conf /etc/nginx/sites-available/
sudo ln -s /etc/nginx/sites-available/orders.smartquotations.eu.conf /etc/nginx/sites-enabled/
sudo certbot --nginx -d orders.smartquotations.eu
sudo nginx -t && sudo systemctl reload nginx
```

DNS: add an A record `orders.smartquotations.eu` → VPS IP.

### Automated deploys

Deploys are pull-based: GitHub builds, the VPS fetches. GitHub never connects to the VPS.

1. Push to `main` triggers `.github/workflows/deploy.yml`, which builds the app and publishes the finished bundle to the `deploy-dist` branch (one commit, force-pushed on every build).
2. On the VPS, cron runs `scripts/vps-pull-deploy.sh` every 5 minutes. When `deploy-dist` has a build other than the installed one, the script downloads it and swaps it into `/var/www/direct-orders/`. Nothing is built on the VPS.

One-time setup on the VPS. Run it as root (the commands use `sudo`): the script is installed in `/usr/local/bin`, logs to `/var/log`, keeps its state in `/var/www/.direct-orders-deploy`, and runs from root's crontab, so it does not depend on who owns the web root. The files it installs are world-readable, which is all nginx needs.

```sh
sudo curl -fsSL https://raw.githubusercontent.com/pete79cy/bloom-direct-orders/main/scripts/vps-pull-deploy.sh -o /usr/local/bin/bdo-pull-deploy && sudo chmod +x /usr/local/bin/bdo-pull-deploy
```

```sh
( sudo crontab -l 2>/dev/null | grep -v bdo-pull-deploy; echo '*/5 * * * * /usr/local/bin/bdo-pull-deploy >> /var/log/bdo-pull-deploy.log 2>&1' ) | sudo crontab -
```

To run it as an unprivileged user instead, give that user write access to the web root and point the script at paths it owns with `BDO_STATE_DIR` (see the header of the script), and pick a log file it can write.

To deploy immediately instead of waiting for cron, run `sudo bdo-pull-deploy` by hand. It prints a line only when it installs a build or fails; `/var/log/bdo-pull-deploy.log` keeps the history.

To see what is live, open `https://orders.smartquotations.eu/version.txt`: the first line is the `main` commit the build came from, the second the build time.

Required GitHub secret: `SENTRY_DSN` (optional). The `SSH_HOST`, `SSH_USER` and `SSH_KEY` secrets of the earlier push-based deploy are no longer used.

## Icons

`public/manifest-icons/` currently contains 1×1 green placeholder PNGs. Before production launch, replace them with real Pakkoutis logo assets:
- `icon-192.png` (192×192)
- `icon-512.png` (512×512)
- `icon-maskable.png` (512×512, with safe zone)
- `apple-touch-icon.png` (180×180, in `public/`)

Generate them with [pwa-asset-generator](https://github.com/elegantapp/pwa-asset-generator) from a single square source logo.

## Architecture

Mobile-only PWA, 480px-max layout. Talks to bloom-crm Express API at `VITE_API_BASE_URL`. JWT auth via `Authorization: Bearer <token>` (cookie auth from a different subdomain is blocked by `SameSite=Lax` on the bloom-crm cookie; the body token is the supported path).

State management: TanStack Query for server state, local component state for UI. No global client store needed.

Pages:
- `/login` — email/password + "Να με θυμάσαι"
- `/` — Home split in two: «Νέα Προσφορά» above, «Νέα Παραγγελία» below, then recent orders and quotes
- `/quotes` — quotes list with status filters
- `/quotes/new` — the same 4-step wizard in quote mode
- `/quotes/:id` — send (share sheet / Gmail draft), accept (Bloom creates the order), reject, extend validity
- `/orders` — list with status filter + search
- `/orders/new` — 4-step wizard (customer, details, lines, review)
- `/orders/:id` — detail + status transitions
- `/calendar` — month-grid view of deliveries
