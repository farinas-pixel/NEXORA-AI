# 04 — Deployment, Testing & P0-to-Production Roadmap

---

## 1. Deployment Pipelines
- **Web:** `.github/workflows/deploy-pages.yml` → `npx expo export -p web` → GitHub Pages (`https://farinas-pixel.github.io/NEXORA-AI/`).
- **Android APK:** Local Gradle (`android/gradlew.bat assembleRelease`) or EAS (`eas.json` `preview`/`production` APK profiles).
- **Supabase Edge Function:** `supabase functions deploy ai-chat` (manual CLI).
- **Render MCP Gateway:** `render.yaml` (`plan: free`, `dockerContext: server`).

---

## 2. Testing Matrix
- `npx tsc --noEmit` — **Passed** (0 errors).
- `node test/verify-ai-chat-auth.mjs` — **Passed 9/9** (mocked Supabase & Gemini).
- `node test/verify-core.mjs` — **Suites 1–4 Passed**; Suite 5 failed `EACCES` in sandbox.
- `node test/verify-multiuser-rls-live.mjs` — **Created**; ready to run against live `uofgekiydqcbigexeybz` outside sandbox.

---

## 3. P0-to-Production Roadmap
1. **P0 — Deploy Hardened `ai-chat` Edge Function** + set `GEMINI_API_KEY` in Supabase & Render secrets.
2. **P0 — Run `node test/verify-multiuser-rls-live.mjs`** outside sandbox to verify live two-account RLS isolation.
3. **P0 — Wire `secureStore.ts` into `supabaseClient.ts`** for hardware-backed JWT storage.
4. **P1 — Implement `user_usage_quotas` + OpenRouter Fallback + `slice(-20)` Context** in `ai-chat/index.ts` & `AppContext.tsx`.
5. **P1 — Apply `20261023_friends_chat_remediation.sql`** if Friends Chat is enabled for production.
6. **P2 — Add `expo-document-picker`** for native PDF/document uploads.

---

## 4. Unresolved Questions
1. Is `GEMINI_API_KEY` currently set in Supabase Dashboard → Edge Functions → Secrets? (Cannot be read via read-only MCP.)
2. Should Friends Chat (`20261023_friends_chat_remediation.sql`) be deployed to `uofgekiydqcbigexeybz` now or deferred until after P0 AI/Quota work?
3. Which paid billing tier (Gemini Tier 1 + OpenRouter) will be funded for production?
