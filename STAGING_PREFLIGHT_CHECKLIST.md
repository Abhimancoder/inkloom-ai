# Inkloom AI — Staging Deployment Preflight Checklist

## 1. Repository & Local Gate Checks
- [ ] `git status --short` reviewed; zero `.env` / secrets staged
- [ ] `npm --prefix backend test` passes `100%` (`0` failed, `0` skipped)
- [ ] `npm --prefix frontend run lint` exits `0` (`0` errors, `0` warnings)
- [ ] `npm --prefix frontend run build` succeeds cleanly
- [ ] All backend JS files pass `node --check`; `python -m py_compile python/main.py` exits `0`
- [ ] `node backend/scripts/validateStagingConfig.js ...` reports **`FAIL=0`** against prepared staging env values

## 2. Production / Staging Isolation Checks
- [ ] Staging `MONGODB_URI` points strictly to dedicated staging DB (`inkloom_staging`), NEVER `/inkloom`
- [ ] `APP_ENV=staging` set on Node backend & Python ML service; `NODE_ENV=production` on hosted backend
- [ ] Staging `JWT_SECRET` (`>= 32` chars) & `INTERNAL_ML_SECRET` (`>= 24` chars) are unique CSPRNG values (never reused from prod or dev)
- [ ] Staging `ALLOWED_ORIGINS` contains explicit HTTPS staging origin(s) only (no `*`, no production Vercel domain, no `localhost`)
- [ ] Staging `VITE_API_URL` targets staging backend HTTPS `/api` URL cleanly (zero secrets prefixed with `VITE_`)
- [ ] Outbound webhooks stay empty or point strictly to non-production sandbox test endpoints

## 3. Database & Storage Readiness
- [ ] Staging Atlas migration runbook executed (`db.getName()` verified `inkloom_staging` first)
- [ ] `provider_1` dropped & composite `{ provider: 1, brandProfileId: 1 }` unique index built
- [ ] `WebhookEvent` partial unique index `{ status: { $in: ["Pending", "Delivered", "Simulated"] } }` built
- [ ] Staging test accounts created cleanly via `backend/scripts/provisionUser.js`
- [ ] Persistent private R2 storage configured (`UPLOAD_STORAGE=r2`, `REQUIRE_PERSISTENT_STORAGE=true`, `R2_*`) — OR ephemeral local disk explicitly permitted (`REQUIRE_PERSISTENT_STORAGE=false`) for temporary smoke tests only

## 4. Go / No-Go Release Approval
- [ ] Explicit user sign-off obtained before running `git commit`, cloud deployment, Atlas staging creation, or R2/S3 provisioning
