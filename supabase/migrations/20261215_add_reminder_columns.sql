-- 20261215_add_reminder_columns.sql
-- NEXORA AI: Add missing columns to public.reminders for save reliability
-- Safe additive migration: only ADDS columns, never drops or recreates the table.
-- Preserves existing RLS policies, indexes, and all existing reminder records.

-- ---------------------------------------------------------------------------
-- 1. Add is_pinned column (referenced by supabaseDataService.mapRowToReminder)
-- ---------------------------------------------------------------------------
ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- 2. Add relaxation_minutes column (referenced by mapRowToReminder and updateReminder)
-- ---------------------------------------------------------------------------
ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS relaxation_minutes INTEGER;

-- ---------------------------------------------------------------------------
-- 3. Add notes column (referenced by supabaseDataService.updateReminder)
-- ---------------------------------------------------------------------------
ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS notes TEXT;

-- ---------------------------------------------------------------------------
-- 4. Add notification_id column (referenced by ReminderItem interface)
-- ---------------------------------------------------------------------------
ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS notification_id TEXT;

-- ---------------------------------------------------------------------------
-- 5. Add client_id column (client-generated idempotency key for stable identity)
-- ---------------------------------------------------------------------------
ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS client_id TEXT;

-- ---------------------------------------------------------------------------
-- 6. Add unique constraint on (user_id, client_id) for idempotent sync retries
-- ---------------------------------------------------------------------------
-- Prevents duplicate inserts if a cloud insert is interrupted and retried.
-- Using a named constraint so it can be dropped/recreated safely.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'reminders_user_id_client_id_key'
      AND conrelid = 'public.reminders'::regclass
  ) THEN
    ALTER TABLE public.reminders
      ADD CONSTRAINT reminders_user_id_client_id_key UNIQUE (user_id, client_id);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Add sync_status column (needed for truthful save confirmation states)
-- ---------------------------------------------------------------------------
ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS sync_status TEXT NOT NULL DEFAULT 'synced'
    CHECK (sync_status IN ('synced', 'pending_sync', 'local_only', 'failed'));

-- ---------------------------------------------------------------------------
-- 8. Add notified column (tracks whether notification was delivered)
-- ---------------------------------------------------------------------------
ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS notified BOOLEAN NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- 7. Add 'snoozed' to status CHECK constraint (code uses 'snoozed' but DB rejects it)
-- ---------------------------------------------------------------------------
-- PostgreSQL does not support ALTER CHECK directly; drop and recreate the constraint.
-- This is safe because existing rows already have valid status values.
ALTER TABLE public.reminders
  DROP CONSTRAINT IF EXISTS reminders_status_check;

ALTER TABLE public.reminders
  ADD CONSTRAINT reminders_status_check
    CHECK (status IN ('pending', 'completed', 'missed', 'cancelled', 'snoozed'));

-- ---------------------------------------------------------------------------
-- 8. Indexes for new columns (additive, preserves existing indexes)
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_reminders_user_sync_status
  ON public.reminders (user_id, sync_status);

CREATE INDEX IF NOT EXISTS idx_reminders_notification_id
  ON public.reminders (notification_id)
  WHERE notification_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 9. Preserve existing RLS policies (no changes)
-- ---------------------------------------------------------------------------
-- RLS policies from 20261009_create_reminders_table.sql remain in effect:
--   "Users can select their own reminders"  (auth.uid() = user_id)
--   "Users can insert their own reminders"  (auth.uid() = user_id)
--   "Users can update their own reminders"  (auth.uid() = user_id)
--   "Users can delete their own reminders"  (auth.uid() = user_id)
-- RLS remains ENABLED from the original migration.
