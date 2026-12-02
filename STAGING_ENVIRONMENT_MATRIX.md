# Inkloom AI — Staging Environment Variable Contract Matrix

> **Rule:** Never copy production credentials, `MONGODB_URI`, `JWT_SECRET`, or live customer webhook tokens into staging. Never expose secrets under Vite `VITE_*` prefixes.

| Variable Name | Service | Required | Secret | Safe Example / Placeholder | Purpose | Expected Validation |
| :--- | :--- | :---: | :---: | :--- | :--- | :--- |
| `APP_ENV` | Backend / Python | **Yes** | No | `staging` | Identifies runtime explicitly as staging | Must equal `staging` for staging isolation validator & Python strict startup |
| `NODE_ENV` | Backend | **Yes** | No | `production` | Activates production security middleware (`SameSite=None; Secure` cookies, fail-closed `MONGODB_URI`/`JWT_SECRET`, sanitized errors) | Must be `production` on hosted HTTPS staging (`Render`) |
| `HOST` | Backend | No | No | `0.0.0.0` | Cloud container bind interface | Defaults cleanly to `0.0.0.0` (`server.js`) |
| `PORT` | Backend / Python | **Yes** | No | `10000` | Port exposed by Render/cloud platform | Integer port injected by platform |
| `TRUST_PROXY` | Backend | **Yes** | No | `1` | Enables accurate `req.ip` & `Secure` cookies behind reverse proxy | Integer `1` behind Render TLS termination |
| `MONGODB_URI` | Backend | **Yes** | **Yes** | `mongodb+srv://stg:***@stg-cluster/inkloom_staging?...` | Connects exclusively to dedicated staging Atlas DB | Valid `mongodb+srv://`, DB name includes `staging`, NEVER `/inkloom` production |
| `STAGING_ALLOWED_DB_HOST` | Backend | Optional | No | `stg-cluster.mongodb.net` | Extra hostname guard against accidental URI paste | Matches `new URL(MONGODB_URI).hostname` |
| `STAGING_EXPECTED_DB_NAME` | Backend | Optional | No | `inkloom_staging` | Exact staging DB name check in `validateStagingIsolation` | Matches parsed DB pathname |
| `JWT_SECRET` | Backend | **Yes** | **Yes** | `<32+ CSPRNG chars>` | HS256 access-token signing key (separate from prod) | Length `>= 32`, non-placeholder |
| `COOKIE_SECURE` | Backend | Optional | No | `true` | Explicit `Secure` + `SameSite=None` refresh/CSRF cookie override | Unset defaults to `true` in `production` and `false` (`SameSite=Lax`) in non-prod; `false` in `production` or invalid strings fail closed |
| `ALLOWED_ORIGINS` | Backend | **Yes** | No | `https://inkloom-staging.vercel.app` | Credentialed CORS + CSRF Origin allowlist | Explicit HTTPS origin(s), no `*`, no prod Vercel URL, no `localhost` |
| `FRONTEND_ORIGIN` | Backend | Optional | No | `https://inkloom-staging.vercel.app` | Secondary origin entry merged into `getAllowedOrigins` | Matches staging HTTPS frontend origin |
| `GROQ_API_KEY` | Backend | No | **Yes** | `gsk_...` | Enables server-side Groq LLM chatbot & RAG rewrites | Never `VITE_` prefixed; honest fallback active if unset |
| `GROQ_MODEL` | Backend | No | No | `llama-3.3-70b-versatile` | Configurable Groq chat/rewrite model | Non-empty string |
| `PYTHON_ML_URL` | Backend | No | No | `https://<staging-ml>.onrender.com` | Base URL for optional ML microservice | HTTPS cloud URL (never `localhost` in cloud staging) |
| `INTERNAL_ML_SECRET` | Backend & Python | **Yes if Python used** | **Yes** | `<24+ CSPRNG chars>` | Mutual authentication header `X-Internal-Secret` (`timingSafeEqual` / `hmac.compare_digest`) | Length `>= 24`, identical across Node & Python, never leaked to client |
| `ALLOWED_ORIGINS` | Python | **Yes if Python used** | No | `https://<staging-backend>.onrender.com` | Restricts FastAPI `CORSMiddleware` (`allow_credentials=False`) | Non-empty explicit origin(s), wildcard `*` rejected |
| `HUBSPOT_ACCESS_TOKEN` | Backend | No | **Yes** | *(empty or test portal token)* | HubSpot draft post sync (`state: DRAFT`) | Server-side only; simulation mode when omitted |
| `WORDPRESS_ENDPOINT` / `WORDPRESS_USERNAME` / `WORDPRESS_APP_PASSWORD` / `WORDPRESS_ALLOWED_HOSTS` | Backend | Conditional (`live` WP only) | Endpoint/Hosts = No; Username/Pass = **Yes** | *(empty or sandbox site)* | WordPress draft post sync (`status: draft`) — Slack URLs instead live per brand in MongoDB `IntegrationConfig.webhookUrl` via `PUT /api/integrations/slack` | HTTPS + explicit `WORDPRESS_ALLOWED_HOSTS`; globally optional unless `live` mode is enabled |
| `UPLOAD_STORAGE` / `REQUIRE_PERSISTENT_STORAGE` / `R2_ACCOUNT_ID` / `R2_BUCKET_NAME` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_ENDPOINT` / `R2_REGION` | Backend | Conditional in staging (`false` allows ephemeral smoke tests; **Mandatory in Production**) | Access/Secret keys = **Yes** | `r2` / `true` / `<acct>` / `inkloom-staging-assets` / `auto` | Private Cloudflare R2 (`@aws-sdk/client-s3`) durable asset storage streamed via authenticated `/api/checks/:id/asset` (no public bucket/URL) | `REQUIRE_PERSISTENT_STORAGE=true` or `NODE_ENV=production` (non-staging) fails closed without valid R2 credentials; offline validator marks ready config `NOT VERIFIED` until live probe |
| `VITE_API_URL` | Frontend | **Yes** | **No (Public)** | `https://<staging-api>.onrender.com/api` | Target API base compiled into Vite frontend | Exact staging HTTPS URL ending `/api`; never prod, never `localhost` |
