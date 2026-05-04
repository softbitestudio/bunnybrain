import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { Hono } from "hono";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL           = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OPENROUTER_API_KEY     = Deno.env.get("OPENROUTER_API_KEY")!;
const MCP_ACCESS_KEY         = Deno.env.get("MCP_ACCESS_KEY")!;
const DEFAULT_USER_ID        = Deno.env.get("DEFAULT_USER_ID")!;

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

async function getEmbedding(text: string): Promise<number[]> {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/text-embedding-3-small",
      input: text,
    }),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => "");
    throw new Error(`OpenRouter embeddings failed: ${r.status} ${msg}`);
  }
  const d = await r.json();
  return d.data[0].embedding;
}

const TIERS = ["ephemeral", "daily", "persistent", "solid", "core"] as const;
type Tier = typeof TIERS[number];

// --- MCP Server ---

const server = new McpServer({
  name: "bunny-brain",
  version: "1.0.0",
});

// Tool 1: Store a memory
server.registerTool(
  "store_memory",
  {
    title: "Store Memory",
    description:
      "Save a new memory to Bunny Brain with a specific decay tier. Default tier is 'daily' (24h half-life). Content is embedded for semantic retrieval. Use 'ephemeral' for short-term context, 'core' for things that should never be forgotten.",
    inputSchema: {
      content: z.string().describe("The memory content to store"),
      tier: z
        .enum(TIERS)
        .optional()
        .default("daily")
        .describe("Memory tier (ephemeral/daily/persistent/solid/core). Determines decay rate."),
      tags: z
        .array(z.string())
        .optional()
        .default([])
        .describe("Searchable labels for this memory"),
      source: z
        .string()
        .optional()
        .describe("Where this memory came from (e.g. 'user', 'assistant', 'import')"),
    },
  },
  async ({ content, tier, tags, source }) => {
    try {
      const embedding = await getEmbedding(content);
      const { data, error } = await supabase
        .from("memories")
        .insert({
          user_id: DEFAULT_USER_ID,
          tier: tier ?? "daily",
          content,
          embedding,
          weight: 1.0,
          tags: tags ?? [],
          source: source ?? null,
          pinned: tier === "core",
        })
        .select("id, tier, weight, pinned")
        .single();

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error storing memory: ${error.message}` }],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Memory stored.\nID: ${data.id}\nTier: ${data.tier}\nWeight: ${Number(data.weight).toFixed(3)}\nPinned: ${data.pinned}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 2: Search memories by semantic similarity
server.registerTool(
  "search_memories",
  {
    title: "Search Memories",
    description:
      "Search Bunny Brain memories by semantic similarity. Use when the user asks what they remember about a topic. Optionally filter by tier or minimum weight.",
    inputSchema: {
      query: z.string().describe("What to search for"),
      limit: z.number().optional().default(10).describe("Max results to return"),
      tier: z
        .enum(TIERS)
        .optional()
        .describe("Restrict search to a specific tier"),
      min_weight: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .default(0)
        .describe("Only return memories with weight above this value"),
      threshold: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .default(0.5)
        .describe("Minimum cosine similarity (0–1). Higher = stricter match."),
    },
  },
  async ({ query, limit, tier, min_weight, threshold }) => {
    try {
      const qEmb = await getEmbedding(query);
      const { data, error } = await supabase.rpc("match_memories", {
        query_embedding: qEmb,
        match_threshold: threshold ?? 0.5,
        match_count: limit ?? 10,
        tier_filter: tier ?? null,
        user_id_filter: DEFAULT_USER_ID,
      });

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Search error: ${error.message}` }],
          isError: true,
        };
      }

      type MemoryRow = {
        id: string;
        tier: string;
        content: string;
        weight: number;
        similarity: number;
        tags: string[];
        pinned: boolean;
      };

      const filtered = ((data ?? []) as MemoryRow[]).filter(
        (m) => m.weight >= (min_weight ?? 0)
      );

      if (!filtered.length) {
        return {
          content: [{ type: "text" as const, text: `No memories found for "${query}".` }],
        };
      }

      const results = filtered.map((m, i) => {
        const parts = [
          `--- ${i + 1}. [${m.tier}] (${(m.similarity * 100).toFixed(1)}% match, weight ${Number(m.weight).toFixed(3)}) ---`,
        ];
        if (m.pinned) parts.push("📌 PINNED");
        if (m.tags?.length) parts.push(`Tags: ${m.tags.join(", ")}`);
        parts.push(`ID: ${m.id}`);
        parts.push(m.content);
        return parts.join("\n");
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `Found ${filtered.length} memory/memories:\n\n${results.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 3: Recall a specific memory (updates last_accessed)
server.registerTool(
  "recall_memory",
  {
    title: "Recall Memory",
    description:
      "Retrieve a specific memory by ID and mark it as accessed. Use when you have a memory ID from a previous search.",
    inputSchema: {
      id: z.string().uuid().describe("The UUID of the memory to recall"),
    },
  },
  async ({ id }) => {
    try {
      const { data, error } = await supabase
        .from("memories")
        .update({ last_accessed: new Date().toISOString() })
        .eq("id", id)
        .eq("user_id", DEFAULT_USER_ID)
        .select("id, tier, content, weight, tags, pinned, source, created_at, last_accessed")
        .single();

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${error.message}` }],
          isError: true,
        };
      }
      if (!data) {
        return {
          content: [{ type: "text" as const, text: `Memory not found: ${id}` }],
          isError: true,
        };
      }

      const parts = [
        `ID: ${data.id}`,
        `Tier: ${data.tier}${data.pinned ? " (📌 PINNED)" : ""}`,
        `Weight: ${Number(data.weight).toFixed(5)}`,
        `Tags: ${data.tags?.length ? data.tags.join(", ") : "none"}`,
        `Source: ${data.source ?? "unknown"}`,
        `Created: ${new Date(data.created_at).toISOString()}`,
        `Last Accessed: ${new Date(data.last_accessed).toISOString()}`,
        `\nContent:\n${data.content}`,
      ];

      return {
        content: [{ type: "text" as const, text: parts.join("\n") }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 4: Pin or unpin a memory
server.registerTool(
  "pin_memory",
  {
    title: "Pin Memory",
    description:
      "Pin a memory to protect it from decay and purge. Pinned memories are never automatically deleted or downgraded. Pass pinned=false to unpin.",
    inputSchema: {
      id: z.string().uuid().describe("The UUID of the memory to pin or unpin"),
      pinned: z
        .boolean()
        .optional()
        .default(true)
        .describe("true to pin (default), false to unpin"),
    },
  },
  async ({ id, pinned }) => {
    try {
      const newPinned = pinned ?? true;
      const { data, error } = await supabase
        .from("memories")
        .update({ pinned: newPinned })
        .eq("id", id)
        .eq("user_id", DEFAULT_USER_ID)
        .select("id, tier, pinned, weight")
        .single();

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${error.message}` }],
          isError: true,
        };
      }
      if (!data) {
        return {
          content: [{ type: "text" as const, text: `Memory not found: ${id}` }],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Memory ${data.id} ${data.pinned ? "📌 pinned" : "unpinned"}.\nTier: ${data.tier} | Weight: ${Number(data.weight).toFixed(3)}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 5: List memories with optional filters
server.registerTool(
  "list_memories",
  {
    title: "List Memories",
    description:
      "List memories filtered by tier, tags, or minimum weight. Returns memories sorted by weight (highest first).",
    inputSchema: {
      tier: z.enum(TIERS).optional().describe("Filter to a specific tier"),
      tags: z
        .array(z.string())
        .optional()
        .describe("Only return memories containing all these tags"),
      min_weight: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Minimum weight threshold"),
      limit: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .default(20)
        .describe("Max memories to return (default 20)"),
    },
  },
  async ({ tier, tags, min_weight, limit }) => {
    try {
      let q = supabase
        .from("memories")
        .select("id, tier, content, weight, tags, pinned, created_at")
        .eq("user_id", DEFAULT_USER_ID)
        .order("weight", { ascending: false })
        .limit(limit ?? 20);

      if (tier) q = q.eq("tier", tier);
      if (min_weight !== undefined) q = q.gte("weight", min_weight);
      if (tags?.length) q = q.contains("tags", tags);

      const { data, error } = await q;

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${error.message}` }],
          isError: true,
        };
      }

      if (!data?.length) {
        return {
          content: [{ type: "text" as const, text: "No memories found matching those filters." }],
        };
      }

      type MemRow = { id: string; tier: string; content: string; weight: number; tags: string[]; pinned: boolean; created_at: string };
      const lines = (data as MemRow[]).map((m, i) => {
        const preview = m.content.length > 80 ? m.content.slice(0, 80) + "…" : m.content;
        const pin = m.pinned ? " 📌" : "";
        return `${i + 1}. [${m.tier}${pin}] w=${Number(m.weight).toFixed(3)} — ${preview}\n   ID: ${m.id}`;
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `${data.length} memory/memories:\n\n${lines.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 6: Force decay on a single memory
server.registerTool(
  "force_decay",
  {
    title: "Force Decay",
    description:
      "Immediately apply the half-life decay formula to a single memory. Useful for testing or manually aging a memory. Respects the same purge/downgrade/promote logic as the hourly cron job.",
    inputSchema: {
      id: z.string().uuid().describe("The UUID of the memory to decay"),
    },
  },
  async ({ id }) => {
    try {
      const { data: mem, error: fetchErr } = await supabase
        .from("memories")
        .select("id, tier, weight, last_decayed_at, pinned")
        .eq("id", id)
        .eq("user_id", DEFAULT_USER_ID)
        .single();

      if (fetchErr || !mem) {
        return {
          content: [{ type: "text" as const, text: `Memory not found: ${id}` }],
          isError: true,
        };
      }

      if (mem.pinned) {
        return {
          content: [{ type: "text" as const, text: `Memory ${id} is pinned — decay skipped.` }],
        };
      }

      if (mem.tier === "core") {
        return {
          content: [{ type: "text" as const, text: `Memory ${id} is tier 'core' — immutable, decay skipped.` }],
        };
      }

      const { data: tierCfg, error: tierErr } = await supabase
        .from("memory_tiers")
        .select("half_life_hours, decay_rate, min_weight, downgrade_to")
        .eq("tier", mem.tier)
        .single();

      if (tierErr || !tierCfg) {
        return {
          content: [{ type: "text" as const, text: `Tier config not found for tier: ${mem.tier}` }],
          isError: true,
        };
      }

      const hoursSince =
        (Date.now() - new Date(mem.last_decayed_at).getTime()) / 3_600_000;
      const halfLivesPassed = hoursSince / Number(tierCfg.half_life_hours);
      const newWeight = Math.max(
        0,
        Number(mem.weight) * Math.pow(Number(tierCfg.decay_rate), halfLivesPassed)
      );

      let outcome = "";

      // Ephemeral purge
      if (mem.tier === "ephemeral" && newWeight < Number(tierCfg.min_weight)) {
        await supabase.from("memories").delete().eq("id", id);
        outcome = `Purged (ephemeral weight ${newWeight.toFixed(5)} < min ${tierCfg.min_weight})`;

      // Solid → core promotion
      } else if (mem.tier === "solid" && newWeight > 0.9) {
        await supabase
          .from("memories")
          .update({ tier: "core", weight: 1.0, pinned: true, last_decayed_at: new Date().toISOString() })
          .eq("id", id);
        outcome = `Promoted to core (weight ${newWeight.toFixed(5)} > 0.9)`;

      // Downgrade
      } else if (mem.tier !== "ephemeral" && newWeight < Number(tierCfg.min_weight) && tierCfg.downgrade_to) {
        await supabase
          .from("memories")
          .update({ tier: tierCfg.downgrade_to, weight: 0.5, last_decayed_at: new Date().toISOString() })
          .eq("id", id);
        outcome = `Downgraded from ${mem.tier} → ${tierCfg.downgrade_to} (weight ${newWeight.toFixed(5)} < min ${tierCfg.min_weight})`;

      // Normal decay
      } else {
        await supabase
          .from("memories")
          .update({ weight: newWeight, last_decayed_at: new Date().toISOString() })
          .eq("id", id);
        outcome = `Decayed: ${Number(mem.weight).toFixed(5)} → ${newWeight.toFixed(5)} (${(hoursSince).toFixed(2)}h elapsed, ${halfLivesPassed.toFixed(3)} half-lives)`;
      }

      return {
        content: [{ type: "text" as const, text: outcome }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 7: Purge (hard delete) a memory
server.registerTool(
  "purge_memory",
  {
    title: "Purge Memory",
    description:
      "Permanently delete a memory by ID. Cannot be undone. Works on any tier including pinned and core memories.",
    inputSchema: {
      id: z.string().uuid().describe("The UUID of the memory to permanently delete"),
    },
  },
  async ({ id }) => {
    try {
      const { error } = await supabase
        .from("memories")
        .delete()
        .eq("id", id)
        .eq("user_id", DEFAULT_USER_ID);

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${error.message}` }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: `Memory ${id} permanently deleted.` }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 8: Memory stats by tier
server.registerTool(
  "memory_stats",
  {
    title: "Memory Stats",
    description:
      "Show a summary of all Bunny Brain memories grouped by tier: count, average weight, and pinned count per tier.",
    inputSchema: {},
  },
  async () => {
    try {
      const { data, error } = await supabase
        .from("memories")
        .select("tier, weight, pinned")
        .eq("user_id", DEFAULT_USER_ID);

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${error.message}` }],
          isError: true,
        };
      }

      type StatRow = { tier: string; weight: number; pinned: boolean };
      const stats: Record<string, { count: number; totalWeight: number; pinned: number }> = {};

      for (const m of (data ?? []) as StatRow[]) {
        if (!stats[m.tier]) stats[m.tier] = { count: 0, totalWeight: 0, pinned: 0 };
        stats[m.tier].count++;
        stats[m.tier].totalWeight += Number(m.weight);
        if (m.pinned) stats[m.tier].pinned++;
      }

      const total = Object.values(stats).reduce((acc, s) => acc + s.count, 0);

      if (total === 0) {
        return {
          content: [{ type: "text" as const, text: "No memories stored yet." }],
        };
      }

      const tierOrder: Tier[] = ["ephemeral", "daily", "persistent", "solid", "core"];
      const lines = tierOrder
        .filter((t) => stats[t])
        .map((t) => {
          const s = stats[t];
          const avg = (s.totalWeight / s.count).toFixed(3);
          return `  ${t.padEnd(12)} ${s.count} memories  avg weight ${avg}  pinned ${s.pinned}`;
        });

      return {
        content: [
          {
            type: "text" as const,
            text: `Bunny Brain — ${total} total memories\n\n${lines.join("\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// --- Hono App with Auth + CORS ---

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-brain-key, accept, mcp-session-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
};

const app = new Hono();

app.options("*", (c) => {
  return c.text("ok", 200, corsHeaders);
});

app.all("*", async (c) => {
  const provided =
    c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key");
  if (!provided || provided !== MCP_ACCESS_KEY) {
    return c.json({ error: "Invalid or missing access key" }, 401, corsHeaders);
  }

  // Fix: Claude Desktop connectors don't send the Accept header that
  // StreamableHTTPTransport requires. Build a patched request if missing.
  if (!c.req.header("accept")?.includes("text/event-stream")) {
    const headers = new Headers(c.req.raw.headers);
    headers.set("Accept", "application/json, text/event-stream");
    const patched = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers,
      body: c.req.raw.body,
      // @ts-ignore -- duplex required for streaming body in Deno
      duplex: "half",
    });
    Object.defineProperty(c.req, "raw", { value: patched, writable: true });
  }

  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  return transport.handleRequest(c);
});

Deno.serve(app.fetch);
