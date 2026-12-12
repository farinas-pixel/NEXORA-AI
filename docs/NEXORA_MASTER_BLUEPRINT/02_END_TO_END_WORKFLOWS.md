# 02 — Detailed End-to-End Workflows

---

## 1. AI Text Chat & Long Conversations
1. **User Interaction:** User sends message in `ActiveChatScreen.tsx`.
2. **State & Persistence:** `AppContext.sendMessage()` appends user message and calls `supabaseDataService.saveConversationMessage(convoId, 'user', ...)`.
3. **Context Window:** Currently `AppContext.tsx:634` slices `messages.slice(-4)` and `ai-chat/index.ts:176` slices `recentMessages.slice(-6)`. **Target:** Expand to `slice(-20)` + rolling `conversations.summary`.
4. **Backend & AI:** `aiService.ts` sends `POST` with `Authorization: Bearer <jwt>` → `ai-chat` verifies `auth.getUser()` → calls Gemini → returns `{ success: true, text, model }`.
5. **Save & Render:** `AppContext` persists assistant reply to `conversation_messages` and appends to `FlatList`.

## 2. Multi-Provider AI Fallback (Planned)
1. `ai-chat` builds a provider-agnostic `messages` array.
2. Calls **Gemini Paid API** (`gemini-2.5-flash-lite` / `flash`).
3. On `429`, `502`, `503`, `504`, or `AbortError` timeout, `ai-chat` translates the exact same `systemInstruction` + `messages` to **OpenRouter Paid API** in the same request — preserving full conversation context with zero interruption.

## 3. Independent Per-Account Usage Quotas (Planned)
1. `ai-chat` derives `authenticatedUserId` from `supabase.auth.getUser()`.
2. Calls `SECURITY DEFINER` RPC `consume_user_quota(authenticatedUserId)` on `public.user_usage_quotas` (`daily_limit = 100`, 24h reset).
3. If `used_today >= daily_limit`, returns `429` with `usage: { used, limit, remaining: 0 }`.
4. Otherwise increments `used_today`, calls AI, and returns `usage` in the response for UI display.

## 4. Reminders & Push Notifications
1. User creates reminder in `CreateTaskScreen.tsx` or via AI intent (`create_reminder`).
2. `reminderService.ts` writes to `public.reminders` (`user_id = auth.uid()`).
3. Schedules local OS notification via `expo-notifications`.
4. **Error Handling:** Android 14+ requires `SCHEDULE_EXACT_ALARM` / `POST_NOTIFICATIONS` runtime permission.

## 5. My Day (Tasks & Goals)
1. `MyDayScreen.tsx` / `PlanDashboardScreen.tsx` loads `tasks` and `goals` via `supabaseDataService.ts` (filtered by `user_id`, cached under `@nexora_<userId>_*`).
2. AI tool intents (`add_planner_task`) execute via `ToolManager.execute()` → write to `public.tasks` → refresh React state.

## 6. Personal Memory Vault
1. User adds memory in `AddMemoryScreen.tsx` or via AI intent (`save_to_memory_vault`).
2. Tier 4 Critical memories are masked/hashed (`verify-core.mjs` Suite 3) or encrypted with AES-256-GCM (`server/src/crypto.ts`).
3. Stored in `public.memories` (`user_id = auth.uid()`).

## 7. Live Voice Interaction & Voice Announcements
1. `LiveVoiceScreen.tsx` requests `RECORD_AUDIO` and starts `expo-speech-recognition`.
2. Final transcript → `AIBrain.process()` → `SpeechService.speak()` (`expo-speech`) with barge-in (`Speech.stop()`) and safety timer (`speechService.ts:47-51`).
3. **Limitation:** Native Android/iOS only; no web STT fallback.

## 8. Automatic Solo Mode Greetings & Airgap
1. When `preferences.soloMode === true`, `AIBrain.process()` sets `isOffline = true` and routes strictly to `sovereign_local` (`verify-core.mjs` Suite 2).
2. Zero cloud requests are made; local greeting and responses are generated on-device.

## 9. Friends Chat & Group Messaging
1. `FriendsChatScreen.tsx` + `socialService.ts` handle user search, `friendships` requests, 1-to-1 chat, and `social_groups`.
2. **Blocker:** `supabase/migrations/20261023_friends_chat_remediation.sql` is **not yet applied** to live `uofgekiydqcbigexeybz`.
