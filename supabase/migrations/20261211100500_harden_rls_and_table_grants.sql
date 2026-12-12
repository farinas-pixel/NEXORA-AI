-- 20261211100500_harden_rls_and_table_grants.sql
-- Security remediation for NEXORA Supabase project (uofgekiydqcbigexeybz):
-- 1. Revoke all table privileges from `anon` on the 8 core application tables.
-- 2. Revoke `TRUNCATE` from `authenticated` on the 8 core application tables
--    while preserving SELECT, INSERT, UPDATE, and DELETE.
-- 3. Preserve `service_role` privileges.
-- 4. Harden `public.conversation_messages` INSERT RLS policy to verify
--    ownership of the parent `public.conversations` row.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Revoke all table privileges from `anon`
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.preferences FROM anon;
REVOKE ALL ON TABLE public.memories FROM anon;
REVOKE ALL ON TABLE public.tasks FROM anon;
REVOKE ALL ON TABLE public.goals FROM anon;
REVOKE ALL ON TABLE public.tool_execution_history FROM anon;
REVOKE ALL ON TABLE public.conversations FROM anon;
REVOKE ALL ON TABLE public.conversation_messages FROM anon;
REVOKE ALL ON TABLE public.reminders FROM anon;

-- ---------------------------------------------------------------------------
-- 2. Revoke TRUNCATE from `authenticated` (preserving SELECT, INSERT, UPDATE, DELETE)
-- ---------------------------------------------------------------------------
REVOKE TRUNCATE ON TABLE public.preferences FROM authenticated;
REVOKE TRUNCATE ON TABLE public.memories FROM authenticated;
REVOKE TRUNCATE ON TABLE public.tasks FROM authenticated;
REVOKE TRUNCATE ON TABLE public.goals FROM authenticated;
REVOKE TRUNCATE ON TABLE public.tool_execution_history FROM authenticated;
REVOKE TRUNCATE ON TABLE public.conversations FROM authenticated;
REVOKE TRUNCATE ON TABLE public.conversation_messages FROM authenticated;
REVOKE TRUNCATE ON TABLE public.reminders FROM authenticated;

-- ---------------------------------------------------------------------------
-- 3. Harden `public.conversation_messages` INSERT RLS policy
--    Preserves existing SELECT, UPDATE, and DELETE policies.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can insert their own conversation messages"
    ON public.conversation_messages;

CREATE POLICY "Users can insert their own conversation messages"
    ON public.conversation_messages
    FOR INSERT
    WITH CHECK (
        auth.uid() = user_id
        AND EXISTS (
            SELECT 1
            FROM public.conversations c
            WHERE c.id = conversation_id
              AND c.user_id = auth.uid()
        )
    );

COMMIT;

-- ---------------------------------------------------------------------------
-- Rollback Considerations (DO NOT EXECUTE unless reverting this migration)
-- ---------------------------------------------------------------------------
-- BEGIN;
--
-- -- Restore previous INSERT policy on public.conversation_messages
-- DROP POLICY IF EXISTS "Users can insert their own conversation messages"
--     ON public.conversation_messages;
-- CREATE POLICY "Users can insert their own conversation messages"
--     ON public.conversation_messages
--     FOR INSERT
--     WITH CHECK (auth.uid() = user_id);
--
-- -- Restore TRUNCATE to authenticated
-- GRANT TRUNCATE ON TABLE
--     public.preferences,
--     public.memories,
--     public.tasks,
--     public.goals,
--     public.tool_execution_history,
--     public.conversations,
--     public.conversation_messages,
--     public.reminders
-- TO authenticated;
--
-- -- Restore all privileges to anon (not recommended)
-- GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
--     public.preferences,
--     public.memories,
--     public.tasks,
--     public.goals,
--     public.tool_execution_history,
--     public.conversations,
--     public.conversation_messages,
--     public.reminders
-- TO anon;
--
-- COMMIT;
