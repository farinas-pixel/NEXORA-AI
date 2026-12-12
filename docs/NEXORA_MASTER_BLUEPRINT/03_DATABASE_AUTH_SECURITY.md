# 03 — Database, Authentication & Security

---

## 1. Live Database Schema (`uofgekiydqcbigexeybz`)
Confirmed via `supabase_mcp` `list_tables`:
1. `public.preferences` (`user_id` PK)
2. `public.memories` (`id` PK, `user_id` NOT NULL)
3. `public.tasks` (`id` PK, `user_id` NOT NULL)
4. `public.goals` (`id` PK, `user_id` NOT NULL)
5. `public.tool_execution_history` (`id` PK, `user_id` NOT NULL)
6. `public.conversations` (`id` PK, `user_id` NOT NULL)
7. `public.conversation_messages` (`id` PK, `conversation_id` FK -> `conversations.id`, `user_id` NOT NULL)
8. `public.reminders` (`id` PK, `user_id` NOT NULL)

**Local-Only (NOT in Live DB Yet):**
- `profiles`, `friendships`, `social_groups`, `social_messages` (`supabase/migrations/20261023_friends_chat_remediation.sql`).

---

## 2. Applied Security Hardening (`20261211101328_harden_rls_and_table_grants`)
- Revoked **all** table privileges from `anon` on all 8 live tables.
- Revoked `TRUNCATE` from `authenticated` on all 8 live tables (preserving `SELECT`, `INSERT`, `UPDATE`, `DELETE`).
- Hardened `conversation_messages` `INSERT` RLS policy to require both `auth.uid() = user_id` AND `EXISTS (SELECT 1 FROM public.conversations c WHERE c.id = conversation_id AND c.user_id = auth.uid())`.

---

## 3. Authentication & Security Decisions
- **Supabase Auth:** Email/password signup, login, logout, password reset (`src/services/auth/authService.ts`).
- **Token Storage Gap:** `src/services/auth/supabaseClient.ts:11` still uses `AsyncStorage` instead of `src/services/secureStore.ts` (`expo-secure-store`).
- **Edge Function Auth:** `supabase/functions/ai-chat/index.ts` has been hardened locally (`401` on missing/invalid JWT, `403` on `body.userId` mismatch, `500` fail-closed on missing env/exception) and `supabase/config.toml` sets `verify_jwt = true`. **Pending deployment.**
