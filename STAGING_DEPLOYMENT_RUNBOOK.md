# Inkloom AI — Staging Deployment Runbook

> Deploy staging services **ONLY** after completing `STAGING_PREFLIGHT_CHECKLIST.md` and `STAGING_ATLAS_MIGRATION_RUNBOOK.md` against a dedicated staging database (`inkloom_staging`). **Never reuse production secrets or production URIs.**

## 1. Deployment Order
1. **MongoDB Atlas (Staging Cluster / `inkloom_staging` DB):**
   - Create isolated staging DB user credentials (least privilege `readWrite` on `inkloom_staging` only).
   - Execute `STAGING_ATLAS_MIGRATION_RUNBOOK.md`.
2. **Optional Python ML Microservice (Render Python Web Service):**
   - **Root Directory:** `python`
   - **Build Command:** `pip install -r requirements.txt`
   - **Start Command:** `uvicorn main:app --host 0.0.0.0 --port $PORT`
   - **Health Check Path:** `/health`
   - **Required Env:** `APP_ENV=staging`, `INTERNAL_ML_SECRET` (`>= 24` chars), `ALLOWED_ORIGINS` (staging backend HTTPS origin).
   - Verify startup fails safely if `INTERNAL_ML_SECRET` is omitted and `/analyze` rejects unauthenticated calls (`401`).
3. **Node.js Backend (Render Web Service — Staging):**
   - **Root Directory:** `backend`
   - **Runtime:** Node `>= 20.0.0` (verified in `backend/package.json`)
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js` (`HOST=0.0.0.0`, `PORT` platform-injected, `SIGTERM`/`SIGINT` drain)
   - **Liveness Path:** `/api/health` | **Readiness Path:** `/api/ready`
   - **Required Env:** `NODE_ENV=production`, `APP_ENV=staging`, `TRUST_PROXY=1`, `MONGODB_URI` (`inkloom_staging`), `JWT_SECRET` (`>= 32` chars), `ALLOWED_ORIGINS` (staging Vercel URL), optional `GROQ_API_KEY`, optional `PYTHON_ML_URL` + matching `INTERNAL_ML_SECRET`.
4. **Provision Staging Users (`backend/scripts/provisionUser.js`):**
   - Run from local/CI shell with `MONGODB_URI` pointing **exclusively** to `inkloom_staging` (`APP_ENV=staging`):
     - Staging Admin (`--role "Admin" --all-brands`)
     - Brand-A Manager (`--role "Brand Manager" --brands <brandA>`)
     - Disabled/negative test account (toggled in DB or tested cleanly)
5. **Frontend Staging App (Vercel Staging Project / Branch Deploy):**
   - **Root Directory:** `frontend`
   - **Framework Preset:** Vite | **Build Command:** `npm run build` | **Output:** `dist`
   - **Env:** `VITE_API_URL=https://<approved-staging-backend-domain>/api`
   - **NEVER** modify the live production Vercel project (`https://inkloom-ai-snowy.vercel.app/`).

## 2. Post-Deploy Live Browser & API Verification
1. Verify `GET /api/health` and `GET /api/ready` return `200` with `database.connected: true` and zero URI leakage.
2. Run browser login on Vercel staging frontend -> inspect Network DevTools:
   - Confirm `POST /api/auth/login` returns `200` with `inkloom_refresh` (`HttpOnly; Secure; SameSite=None; Path=/api/auth`) and `inkloom_csrf` (`Path=/api/auth`) cookies and **NO `refreshToken` in JSON**.
   - Reload browser tab -> confirm silent `POST /api/auth/refresh` sends cookie + `X-CSRF-Token` -> `200` (`403` when header missing/mismatched).
   - Sign out -> confirm immediate subsequent API call & refresh both return `401`.
   - Test across Chrome + Safari/Firefox (evaluate Option B same-site custom subdomains `staging-app.*` + `staging-api.*` if third-party cookie shields block cross-site reload).
3. Test visual upload + `GET /api/checks/:id/asset` Blob preview + cross-brand Brand B `403` denial (`F-10` non-persistence caveat acknowledged).
4. Test Monitoring (`MonitoringView` brand + `contentSnapshot`), Admin Global vs Brand `IntegrationsView` scope, RAG rewrite (`GROQ_API_KEY` or fallback), and simulation-mode webhook approval idempotency.
