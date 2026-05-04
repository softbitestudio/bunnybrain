-- Bunny Brain — Entropic Memory with Half-Life Decay
--
-- Adds a tiered memory system where memories fade over time according to
-- exponential decay. Five tiers govern how long a memory lives before
-- degrading or being purged:
--
--   ephemeral  (6h)  → purged when weight falls below min_weight
--   daily      (24h) → downgrades to persistent
--   persistent (72h) → downgrades to solid
--   solid      (168h)→ promoted to core when weight stays above 0.9
--   core       (∞)   → immutable; decay_rate = 0, auto-pinned on promotion
--
-- Decay formula:
--   new_weight = current_weight * (decay_rate ^ half_lives_passed)
--   half_lives_passed = hours_since_last_decay / half_life_hours
--
-- The hourly pg_cron job (bunny-brain-decay) drives all transitions.
-- Pinned memories are exempt from decay and purge at all tiers.
--
-- PREREQUISITES
--   - Working Open Brain setup (docs/01-getting-started.md)
--   - pg_cron extension enabled in Supabase Dashboard → Extensions
--   - vector extension (already present from Open Brain setup)

BEGIN;

-- ============================================================
-- 0. PREREQUISITE CHECK
-- ============================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'thoughts'
  ) THEN
    RAISE EXCEPTION
      'bunny-brain requires the public.thoughts table. '
      'Run docs/01-getting-started.md first, then re-apply this schema.';
  END IF;
END $$;

-- ============================================================
-- 1. MEMORY TIERS CONFIG TABLE
-- ============================================================

CREATE TABLE IF NOT EXISTS public.memory_tiers (
    tier              TEXT PRIMARY KEY,
    half_life_hours   NUMERIC(8,2),
    decay_rate        NUMERIC(6,4) NOT NULL CHECK (decay_rate >= 0.0 AND decay_rate <= 1.0),
    min_weight        NUMERIC(5,4) NOT NULL DEFAULT 0.001,
    downgrade_to      TEXT REFERENCES public.memory_tiers(tier)
);

COMMENT ON TABLE  public.memory_tiers IS 'Configuration for Bunny Brain memory tiers. Drives decay_memories().';
COMMENT ON COLUMN public.memory_tiers.half_life_hours IS 'Hours until weight halves. NULL = infinite (core tier).';
COMMENT ON COLUMN public.memory_tiers.decay_rate IS 'Multiplier per half-life. 0.5 = halves each period.';
COMMENT ON COLUMN public.memory_tiers.min_weight IS 'Weight below which the memory is purged or downgraded.';
COMMENT ON COLUMN public.memory_tiers.downgrade_to IS 'Tier to move to when weight < min_weight. NULL means purge.';

-- Seed tiers in topological order (core first, since others FK reference it)
INSERT INTO public.memory_tiers (tier, half_life_hours, decay_rate, min_weight, downgrade_to) VALUES
  ('core',        NULL,  0.0,    1.0,   NULL),
  ('solid',       168.0, 0.0625, 0.001, 'core'),
  ('persistent',   72.0, 0.125,  0.001, 'solid'),
  ('daily',        24.0, 0.25,   0.001, 'persistent'),
  ('ephemeral',     6.0, 0.5,    0.001, NULL)
ON CONFLICT (tier) DO NOTHING;

-- ============================================================
-- 2. MEMORIES TABLE
-- ============================================================

CREATE TABLE IF NOT EXISTS public.memories (
    id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID        NOT NULL,
    tier             TEXT        NOT NULL REFERENCES public.memory_tiers(tier) DEFAULT 'daily',
    content          TEXT        NOT NULL,
    embedding        VECTOR(1536),
    weight           NUMERIC(6,5) NOT NULL DEFAULT 1.0
                     CHECK (weight >= 0.0 AND weight <= 1.0),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_accessed    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_decayed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    tags             TEXT[]      NOT NULL DEFAULT '{}',
    pinned           BOOLEAN     NOT NULL DEFAULT FALSE,
    source           TEXT
);

COMMENT ON TABLE  public.memories IS 'Bunny Brain: tiered memories with half-life decay.';
COMMENT ON COLUMN public.memories.weight IS 'Current importance score 0.0–1.0. Decremented hourly by decay_memories().';
COMMENT ON COLUMN public.memories.last_decayed_at IS 'Timestamp of last decay pass. Used to compute incremental decay delta.';
COMMENT ON COLUMN public.memories.pinned IS 'Pinned memories are exempt from all decay and purge operations.';
COMMENT ON COLUMN public.memories.tier IS 'Current memory tier. Transitions driven by decay_memories().';

-- ============================================================
-- 3. INDEXES
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_memories_embedding
    ON public.memories USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_memories_user_tier
    ON public.memories (user_id, tier);

CREATE INDEX IF NOT EXISTS idx_memories_user_weight
    ON public.memories (user_id, weight DESC);

CREATE INDEX IF NOT EXISTS idx_memories_pinned
    ON public.memories (user_id, pinned) WHERE pinned = TRUE;

-- Partial index: core memories never decay, exclude them from decay scans
CREATE INDEX IF NOT EXISTS idx_memories_last_decayed
    ON public.memories (last_decayed_at) WHERE tier <> 'core';

CREATE INDEX IF NOT EXISTS idx_memories_tags
    ON public.memories USING GIN (tags);

-- ============================================================
-- 4. ROW LEVEL SECURITY
-- ============================================================

ALTER TABLE public.memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_tiers ENABLE ROW LEVEL SECURITY;

CREATE POLICY "service_role full access on memories"
    ON public.memories FOR ALL TO service_role
    USING (true) WITH CHECK (true);

CREATE POLICY "service_role full access on memory_tiers"
    ON public.memory_tiers FOR ALL TO service_role
    USING (true) WITH CHECK (true);

CREATE POLICY "authenticated can read memory_tiers"
    ON public.memory_tiers FOR SELECT TO authenticated
    USING (true);

-- ============================================================
-- 5. GRANTS
-- ============================================================

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.memories TO service_role;
GRANT SELECT ON TABLE public.memory_tiers TO service_role;
GRANT SELECT ON TABLE public.memory_tiers TO authenticated;

-- ============================================================
-- 6. match_memories() — VECTOR SEARCH
-- ============================================================

CREATE OR REPLACE FUNCTION public.match_memories(
    query_embedding  VECTOR(1536),
    match_threshold  FLOAT   DEFAULT 0.5,
    match_count      INT     DEFAULT 10,
    tier_filter      TEXT    DEFAULT NULL,
    user_id_filter   UUID    DEFAULT NULL
)
RETURNS TABLE (
    id            UUID,
    tier          TEXT,
    content       TEXT,
    weight        NUMERIC,
    similarity    FLOAT,
    tags          TEXT[],
    pinned        BOOLEAN,
    source        TEXT,
    created_at    TIMESTAMPTZ,
    last_accessed TIMESTAMPTZ
)
LANGUAGE plpgsql AS $$
BEGIN
    RETURN QUERY
    SELECT
        m.id,
        m.tier,
        m.content,
        m.weight,
        (1 - (m.embedding <=> query_embedding))::FLOAT AS similarity,
        m.tags,
        m.pinned,
        m.source,
        m.created_at,
        m.last_accessed
    FROM public.memories m
    WHERE
        (1 - (m.embedding <=> query_embedding)) > match_threshold
        AND (tier_filter IS NULL OR m.tier = tier_filter)
        AND (user_id_filter IS NULL OR m.user_id = user_id_filter)
    ORDER BY m.embedding <=> query_embedding
    LIMIT match_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.match_memories(VECTOR, FLOAT, INT, TEXT, UUID) TO service_role;

-- ============================================================
-- 7. decay_memories() — HOURLY DECAY JOB
-- ============================================================

CREATE OR REPLACE FUNCTION public.decay_memories()
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    rec               RECORD;
    tier_cfg          RECORD;
    hours_elapsed     NUMERIC;
    half_lives_passed NUMERIC;
    new_weight        NUMERIC;
BEGIN
    FOR rec IN
        SELECT id, tier, weight, last_decayed_at
        FROM   public.memories
        WHERE  tier <> 'core'
          AND  pinned = FALSE
    LOOP
        SELECT * INTO tier_cfg
        FROM   public.memory_tiers
        WHERE  tier = rec.tier;

        hours_elapsed := EXTRACT(EPOCH FROM (now() - rec.last_decayed_at)) / 3600.0;

        -- Skip rows processed less than 1 second ago (prevents floating-point noise on rapid calls)
        IF hours_elapsed < 0.000278 THEN
            CONTINUE;
        END IF;

        half_lives_passed := hours_elapsed / tier_cfg.half_life_hours;
        new_weight := GREATEST(0.0, rec.weight * POWER(tier_cfg.decay_rate, half_lives_passed));

        -- Ephemeral below threshold → PURGE
        IF rec.tier = 'ephemeral' AND new_weight < tier_cfg.min_weight THEN
            DELETE FROM public.memories WHERE id = rec.id;

        -- Solid weight stayed above 0.9 after decay → PROMOTE to core (auto-pin)
        ELSIF rec.tier = 'solid' AND new_weight > 0.9 THEN
            UPDATE public.memories
            SET    tier            = 'core',
                   weight          = 1.0,
                   pinned          = TRUE,
                   last_decayed_at = now()
            WHERE  id = rec.id;

        -- Non-ephemeral below threshold → DOWNGRADE to next tier (reset weight to 0.5)
        ELSIF rec.tier <> 'ephemeral'
          AND new_weight < tier_cfg.min_weight
          AND tier_cfg.downgrade_to IS NOT NULL
        THEN
            UPDATE public.memories
            SET    tier            = tier_cfg.downgrade_to,
                   weight          = 0.5,
                   last_decayed_at = now()
            WHERE  id = rec.id;

        -- Normal decay → update weight in place
        ELSE
            UPDATE public.memories
            SET    weight          = new_weight,
                   last_decayed_at = now()
            WHERE  id = rec.id;
        END IF;
    END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION public.decay_memories() TO service_role;

COMMIT;

-- ============================================================
-- 8. pg_cron SCHEDULE
--
-- Run AFTER enabling pg_cron in Supabase Dashboard → Extensions.
-- This is separated from the transaction above because cron.schedule()
-- cannot run inside a transaction block.
-- ============================================================

-- SELECT cron.schedule('bunny-brain-decay', '0 * * * *', 'SELECT public.decay_memories()');
--
-- To verify the job was registered:
-- SELECT * FROM cron.job WHERE jobname = 'bunny-brain-decay';
--
-- To remove the job if needed:
-- SELECT cron.unschedule('bunny-brain-decay');
