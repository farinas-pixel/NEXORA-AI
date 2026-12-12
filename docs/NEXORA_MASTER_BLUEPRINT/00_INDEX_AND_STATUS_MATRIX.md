# NEXORA AI — Master Product Blueprint (Index & Status Matrix)

**Repository:** `farinas-pixel/NEXORA-AI` | **Workspace:** `F:\NEXORA AI` | **Supabase Project:** `uofgekiydqcbigexeybz`

---

## 1. Blueprint Documents
1. [`00_INDEX_AND_STATUS_MATRIX.md`](./00_INDEX_AND_STATUS_MATRIX.md) — Product vision, truthfulness legend, and complete feature/screen status matrix.
2. [`01_ARCHITECTURE_AND_APIS.md`](./01_ARCHITECTURE_AND_APIS.md) — System architecture, Mermaid diagrams, API & MCP tool catalog, failure handling, and cost estimates.
3. [`02_END_TO_END_WORKFLOWS.md`](./02_END_TO_END_WORKFLOWS.md) — Detailed end-to-end workflows (Reminders, My Day, Memory, Tasks, Goals, Long Conversations, Multi-Provider Fallback, Per-Account Quotas, Voice Announcements, Solo Mode Greetings).
4. [`03_DATABASE_AUTH_SECURITY.md`](./03_DATABASE_AUTH_SECURITY.md) — Live vs. local-only database tables, ER relationships, RLS policies, authentication flows, and security decisions.
5. [`04_DEPLOYMENT_TESTING_ROADMAP.md`](./04_DEPLOYMENT_TESTING_ROADMAP.md) — Deployment pipelines, testing matrix, P0-to-production roadmap, and unresolved questions.

---

## 2. Product Vision
**NEXORA AI** is a commercial, sovereign personal AI assistant for Android, iOS, and Web, built with Expo SDK 57, React Native 0.86.3, TypeScript, Supabase, and Google Gemini. It supports **English, Tamil, and Tanglish** (plus Hindi UI/News), real backend tool execution via **MCP (JSON-RPC 2.0)**, offline **Solo Mode**, personal memory, daily planning, and private social messaging.

---

## 3. Complete Feature & Screen Status Matrix

| Feature / Screen | Code Exists | Configured | Deployed | Integration-Tested | Device-Tested | Production-Verified | Notes / Contradictions Resolved |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Intro Video (`IntroVideoScreen.tsx`)** | Yes | Yes | Yes (Web) | No | Partial (prior build) | No | Latest auto-play fix is local only; not yet pushed/rebuilt. |
| **Splash / Welcome / Language (`SplashScreen`, `WelcomeScreen`, `LanguageSelectionScreen`)** | Yes | Yes | Yes (Web) | Yes (`verify-welcome-responsive.mjs`) | Yes | Yes (Web) | Responsive layout verified on Web. |
| **Auth (`SignInScreen`, `CreateAccountScreen`, `authService.ts`)** | Yes | Yes | Yes | Partial (static) | No | No | `supabaseClient.ts` uses `AsyncStorage` instead of `expo-secure-store`. |
| **AI Text Chat (`ActiveChatScreen.tsx`, `aiService.ts`)** | Yes | Yes | Yes (v5) | Partial (`verify-ai-chat-auth.mjs` mocked) | No | **No** | **Live `ai-chat` is v5 (has auth bypass); hardened local `ai-chat` not yet deployed.** |
| **Long Conversations & Context (`AppContext.tsx:634`)** | Partial | No | No | No | No | No | Currently capped at `messages.slice(-4)` / `slice(-6)`. |
| **Multi-Provider Fallback (Gemini + OpenRouter)** | **Planned** | No | No | No | No | No | Currently only Gemini model fallback (`3.5-flash-lite` -> `3.1-flash-lite`). |
| **Per-Account Usage Quotas (`user_usage_quotas`)** | **Missing** | No | No | No | No | No | Designed in blueprint; not yet implemented in SQL or `ai-chat`. |
| **Live Voice (`LiveVoiceScreen.tsx`, `speechService.ts`)** | Yes | Yes | Yes | No | No | No | Native STT/TTS (`expo-speech-recognition`, `expo-speech`); no web STT fallback. |
| **Solo Mode (`soloModeService.ts`, `aiBrain.ts`)** | Yes | Yes | Yes | Yes (`verify-core.mjs` Suite 2) | No | No | Enforces `isOffline=true` & `sovereign_local`. |
| **My Day / Tasks / Goals / Reminders (`MyDayScreen`, `CreateTaskScreen`, `reminderService.ts`)** | Yes | Yes | Yes | No | No | No | Tables exist in live DB with RLS; physical device notification timing unverified. |
| **Memory Vault (`MemoryVaultScreen`, `AddMemoryScreen`, `crypto.ts`)** | Yes | Yes | Yes | Yes (`verify-core.mjs` Suite 3) | No | No | AES-256-GCM masking verified; `pgvector` semantic search not implemented. |
| **Daily News (`NewsIntelligenceScreen`, `dailyNewsService.ts`)** | Yes | Yes | Yes | Yes (`verify-core.mjs` Suite 9) | No | No | BBC RSS + local notifications + TTS. |
| **Friends Chat (`FriendsChatScreen`, `socialService.ts`)** | Yes | Local SQL | **No** | No | No | **No** | **Live `uofgekiydqcbigexeybz` does NOT have `profiles`, `friendships`, `social_groups`, `social_messages` yet.** |
| **MCP Gateway (`server/src/mcpServer.ts`, `mcpClient.ts`)** | Yes | Yes | Render (`nexora-ai-mcp`) | Yes (`verify-core.mjs` Suite 4) | No | No | Single-node in-memory SSE; Render `GEMINI_API_KEY` missing (502). |
| **Native Document/PDF Upload (`ActiveChatScreen.tsx:168-194`)** | **Web-only** | No | Web only | No | No | No | Shows alert on native iOS/Android (`expo-document-picker` missing). |
