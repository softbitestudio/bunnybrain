# Bunny Brain 🐰🧠

> Entropic memory with half-life decay — Open Brain that forgets like a human.

## What It Does

Adds a tiered memory system where every thought starts at full weight (1.0) and decays exponentially over time. Memories that aren't reinforced degrade through five tiers — ephemeral (6h half-life) → daily (24h) → persistent (72h) → solid (168h) → core (∞) — and are purged or promoted based on their weight. Pin a memory to make it immortal. Let it fade to let it go.

## Prerequisites

- Working Open Brain setup ([guide](../../docs/01-getting-started.md))
- `pg_cron` enabled in your Supabase project (free plan supported)
- OpenRouter API key (already used by Open Brain for embeddings)
- Supabase CLI installed and linked to your project
- Read the [RLS primitive](../../primitives/rls/README.md) if you haven't yet
- Read the [Deploy an Edge Function primitive](../../primitives/deploy-edge-function/README.md)

## Tier Reference

| Tier | Half-Life | Decay Rate | Fate When Underweight |
|---|---|---|---|
| ephemeral | 6h | 0.5 | Purged |
| daily | 24h | 0.25 | → persistent |
| persistent | 72h | 0.125 | → solid |
| solid | 168h | 0.0625 | → core (if weight > 0.9) or persistent |
| core | ∞ | 0 | Immutable, auto-pinned |

Decay formula: `new_weight = current_weight × (decay_rate ^ half_lives_elapsed)`

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
BUNNY BRAIN -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR OPEN BRAIN SETUP
  Project URL:           ____________
  Service role key:      ____________
  OpenRouter API key:    ____________
  MCP access key:        ____________
  Default user ID:       ____________

--------------------------------------
```

---

![Step 1](https://img.shields.io/badge/Step_1-Enable_pg__cron-8E24AA?style=for-the-badge)

In your **Supabase Dashboard**, go to **Database → Extensions**, search for `pg_cron`, and click **Enable**.

> [!IMPORTANT]
> This step must be done before running the schema SQL. The `cron.schedule()` call will fail if the extension isn't present.

✅ **Done when:** `pg_cron` shows as **Enabled** in the Extensions list.

---

![Step 2](https://img.shields.io/badge/Step_2-Run_the_Schema-8E24AA?style=for-the-badge)

Open the **Supabase SQL Editor** and run the following blocks in order.

![2.1](https://img.shields.io/badge/2.1-Create_Tables_and_Functions-555?style=for-the-badge&labelColor=8E24AA)

<details>
<summary>📋 <strong>SQL: memory_tiers + memories + match_memories() + decay_memories()</strong></summary>

Paste and run the full contents of [`schema.sql`](./schema.sql) **except** the final `cron.schedule` line (that comes in Step 2.2).

</details>

![2.2](https://img.shields.io/badge/2.2-Schedule_the_Decay_Job-555?style=for-the-badge&labelColor=8E24AA)

<details>
<summary>📋 <strong>SQL: Schedule hourly decay via pg_cron</strong></summary>

```sql
SELECT cron.schedule('bunny-brain-decay', '0 * * * *', 'SELECT public.decay_memories()');
```

> [!NOTE]
> This must be run **outside** a transaction block. Run it as a standalone statement in the SQL Editor.

</details>

✅ **Done when:** The SQL Editor shows no errors, `Table Editor` shows `memory_tiers` (5 rows) and `memories` tables, and `Database → Functions` shows `match_memories` and `decay_memories`.

Verify the cron job:
```sql
SELECT jobname, schedule, command FROM cron.job WHERE jobname = 'bunny-brain-decay';
```

---

![Step 3](https://img.shields.io/badge/Step_3-Deploy_the_Edge_Function-8E24AA?style=for-the-badge)

Copy the `index.ts` and `deno.json` files from this folder to your Supabase functions directory:

```bash
cp recipes/bunny-brain/index.ts  supabase/functions/bunny-brain-mcp/index.ts
cp recipes/bunny-brain/deno.json supabase/functions/bunny-brain-mcp/deno.json
```

Then deploy:

```bash
supabase functions deploy bunny-brain-mcp --no-verify-jwt
```

✅ **Done when:** `supabase functions list` shows `bunny-brain-mcp` as **ACTIVE**.

---

![Step 4](https://img.shields.io/badge/Step_4-Set_Secrets-8E24AA?style=for-the-badge)

Set the required environment variables for the Edge Function:

```bash
supabase secrets set DEFAULT_USER_ID=your-supabase-user-uuid
```

> [!NOTE]
> `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `OPENROUTER_API_KEY`, and `MCP_ACCESS_KEY` are already set from your Open Brain setup. Only `DEFAULT_USER_ID` is new.

To find your user ID:
```sql
SELECT id FROM auth.users LIMIT 1;
```

✅ **Done when:** `supabase secrets list` shows `DEFAULT_USER_ID` in the output.

---

![Step 5](https://img.shields.io/badge/Step_5-Connect_to_Your_AI-8E24AA?style=for-the-badge)

Your Bunny Brain MCP URL:

```
https://YOUR_PROJECT_REF.supabase.co/functions/v1/bunny-brain-mcp?key=YOUR_MCP_ACCESS_KEY
```

**Claude Desktop:** Settings → Connectors → Add custom connector → paste URL

**Claude Code:**
```bash
claude mcp add --transport http bunny-brain \
  "https://YOUR_PROJECT_REF.supabase.co/functions/v1/bunny-brain-mcp" \
  --header "x-brain-key:YOUR_MCP_ACCESS_KEY"
```

✅ **Done when:** Your AI client shows **8 Bunny Brain tools**: `store_memory`, `search_memories`, `recall_memory`, `pin_memory`, `list_memories`, `force_decay`, `purge_memory`, `memory_stats`.

---

![Step 6](https://img.shields.io/badge/Step_6-Test_It-8E24AA?style=for-the-badge)

Try these prompts in order:

1. `"Store an ephemeral memory: I need to pick up milk"` → should confirm `tier=ephemeral, weight=1.000`
2. `"Search my memories about milk"` → should return the memory with a similarity score
3. `"Show memory stats"` → should show 1 ephemeral memory, avg weight 1.000
4. `"Force decay on memory [ID from step 1]"` → should show the decayed weight
5. `"Pin memory [ID]"` → should confirm `📌 pinned`
6. `"List all memories"` → should show the memory with current weight and tier

## Expected Outcome

After completing setup you have a memory system that:

- Stores any text as an embedding-backed memory in a specific decay tier
- Retrieves memories semantically — ask about a topic, get back relevant memories with similarity scores and current weights
- Decays automatically every hour via pg_cron — ephemeral memories vanish, older ones gradually lose weight and tier-down
- Promotes solid memories to immutable `core` status if they maintain high weight (stay relevant)
- Gives you full manual control: pin to protect, purge to delete, force_decay to fast-forward aging

## Troubleshooting

**Issue: `relation "memory_tiers" does not exist`**
Solution: The schema SQL didn't run successfully. Re-run `schema.sql` in the SQL Editor and check for errors.

**Issue: `function cron.schedule does not exist`**
Solution: pg_cron isn't enabled. Complete Step 1 first, then re-run the `cron.schedule(...)` statement.

**Issue: `permission denied for table memories`**
Solution: The GRANT statement didn't run. Execute the GRANT block from `schema.sql` manually in the SQL Editor.

**Issue: Memories aren't decaying**
Solution: Check the cron job is registered and running:
```sql
SELECT jobname, schedule, last_run, next_run FROM cron.job WHERE jobname = 'bunny-brain-decay';
```
If `last_run` is NULL and next_run is in the past, the job may have failed — check `cron.job_run_details` for error messages.

**Issue: `force_decay` returns the same weight**
Solution: The tool was called too quickly after the last decay (< 1 second). Wait a moment and try again, or set `last_decayed_at` back manually to simulate elapsed time:
```sql
UPDATE memories SET last_decayed_at = now() - interval '12 hours' WHERE id = 'your-id';
```

**Issue: OpenRouter embeddings error on `store_memory` or `search_memories`**
Solution: Verify `OPENROUTER_API_KEY` is set: `supabase secrets list`. If it's missing, set it: `supabase secrets set OPENROUTER_API_KEY=your-key`.
