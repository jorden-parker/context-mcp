import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Database } from "bun:sqlite";
import { z } from "zod";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execSync } from "node:child_process";

// ─── Configuration ───────────────────────────────────────────────────────────

const MAX_ROWS = 20;
const SUMMARY_LIMIT = 5;
const VALUE_TRUNCATE_LENGTH = 300;

// Central database — one db for all projects
const DB_PATH =
  process.env.CONTEXT_DB_PATH ||
  path.join(os.homedir(), ".context", "context.db");

// ─── Git Detection ───────────────────────────────────────────────────────────

function execGit(args: string): string | null {
  try {
    return execSync(`git ${args}`, {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function getGitBranch(): string {
  return execGit("branch --show-current") || "main";
}

function getRepoName(): string {
  const root = execGit("rev-parse --show-toplevel");
  return root ? path.basename(root) : path.basename(process.cwd());
}

/**
 * Auto-detect project as "repo/branch".
 * Called fresh each time so it picks up branch changes in worktrees.
 */
function detectProject(): string {
  return `${getRepoName()}/${getGitBranch()}`;
}

/** Resolve project: use provided value or auto-detect */
function resolveProject(project?: string): string {
  return project && project.length > 0 ? project : detectProject();
}

// ─── Database Setup ──────────────────────────────────────────────────────────

const dbDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const db = new Database(DB_PATH);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS project_context (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project       TEXT NOT NULL,
    category      TEXT NOT NULL DEFAULT 'general',
    key           TEXT NOT NULL,
    value         TEXT NOT NULL,
    author        TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_context_project_category
    ON project_context (project, category);
  CREATE INDEX IF NOT EXISTS idx_context_updated
    ON project_context (project, updated_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_context_unique_key
    ON project_context (project, category, key);
`);

// ─── Prepared Statements ─────────────────────────────────────────────────────

const stmts = {
  categoryCounts: db.prepare(`
    SELECT category, COUNT(*) AS count
    FROM project_context WHERE project = ?
    GROUP BY category ORDER BY category
  `),

  categoryCountsWithLatest: db.prepare(`
    SELECT category, COUNT(*) AS count, MAX(updated_at) AS latest
    FROM project_context WHERE project = ?
    GROUP BY category ORDER BY category
  `),

  recentByCategory: db.prepare(`
    SELECT key, value, author, updated_at
    FROM project_context
    WHERE project = ? AND category = ?
    ORDER BY updated_at DESC LIMIT ?
  `),

  upsert: db.prepare(`
    INSERT INTO project_context (project, category, key, value, author, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (project, category, key)
    DO UPDATE SET value = excluded.value, author = excluded.author, updated_at = datetime('now')
  `),

  deleteEntry: db.prepare(`
    DELETE FROM project_context
    WHERE project = ? AND category = ? AND key = ?
  `),

  listProjects: db.prepare(`
    SELECT project, COUNT(*) AS count, MAX(updated_at) AS latest
    FROM project_context
    GROUP BY project ORDER BY latest DESC
  `),
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface ContextRow {
  key: string;
  value: string;
  category?: string;
  author?: string;
  updated_at?: string;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max) + "…";
}

function formatCompact(rows: ContextRow[]): string {
  if (rows.length === 0) return "No entries found.";
  return rows
    .map((r) => {
      const meta = [r.category, r.author].filter(Boolean).join(", ");
      const tag = meta ? ` (${meta})` : "";
      return `- **${r.key}**${tag}: ${truncate(r.value, VALUE_TRUNCATE_LENGTH)}`;
    })
    .join("\n");
}

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

// Optional project schema — reused across all tools
const optionalProject = z
  .string()
  .optional()
  .describe("Project identifier. Leave empty to auto-detect from git repo/branch.");

// ─── Server ──────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "context-mcp-server",
  version: "2.0.0",
});

// ─── Tool: List Projects ────────────────────────────────────────────────────

server.registerTool(
  "context_projects",
  {
    title: "List All Projects",
    description:
      "Shows all projects in the context database with entry counts. Use to discover what context exists across your work.",
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => {
    const rows = stmts.listProjects.all() as Array<{
      project: string;
      count: number;
      latest: string;
    }>;

    if (rows.length === 0) return text("No projects in the context database.");

    const current = detectProject();
    const output = rows
      .map((r) => {
        const marker = r.project === current ? " ← current" : "";
        return `- **${r.project}**: ${r.count} entries${marker}`;
      })
      .join("\n");

    return text(output);
  }
);

// ─── Tool: List Categories ──────────────────────────────────────────────────

server.registerTool(
  "context_categories",
  {
    title: "List Context Categories",
    description:
      "Category names and entry counts for a project. Very lightweight. Auto-detects current project if omitted.",
    inputSchema: { project: optionalProject },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ project }) => {
    const p = resolveProject(project);
    const counts = stmts.categoryCountsWithLatest.all(p) as Array<{
      category: string;
      count: number;
      latest: string;
    }>;

    if (counts.length === 0) return text(`No context for '${p}'.`);

    const output =
      `**${p}**\n` +
      counts.map((c) => `- ${c.category}: ${c.count} entries`).join("\n");

    return text(output);
  }
);

// ─── Tool: Get Summary ──────────────────────────────────────────────────────

server.registerTool(
  "context_summary",
  {
    title: "Get Project Context Summary",
    description:
      "Compact overview with recent entries per category. Auto-detects current project if omitted.",
    inputSchema: {
      project: optionalProject,
      per_category: z
        .number()
        .int()
        .min(1)
        .max(10)
        .default(SUMMARY_LIMIT)
        .describe("Recent entries per category (default 5, max 10)"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ project, per_category }) => {
    const p = resolveProject(project);
    const limit = Math.min(per_category, 10);

    const counts = stmts.categoryCounts.all(p) as Array<{
      category: string;
      count: number;
    }>;

    if (counts.length === 0) return text(`No context for '${p}'.`);

    let out = `# Context: ${p}\n\n`;
    out += `**Total entries:** ${counts.reduce((s, c) => s + c.count, 0)}\n\n`;

    for (const cat of counts) {
      const recent = stmts.recentByCategory.all(p, cat.category, limit) as ContextRow[];
      out += `## ${cat.category} (${cat.count})\n`;
      out += formatCompact(recent);
      out += "\n\n";
    }

    return text(out.trim());
  }
);

// ─── Tool: Query Context ────────────────────────────────────────────────────

server.registerTool(
  "context_query",
  {
    title: "Query Project Context",
    description:
      "Retrieve specific entries. Use exact key lookup for full values. Auto-detects current project if omitted.",
    inputSchema: {
      project: optionalProject,
      category: z.string().optional().describe("Filter by category"),
      search: z.string().optional().describe("Search key or value (case-insensitive)"),
      key: z.string().optional().describe("Exact key for full untruncated value"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_ROWS)
        .default(10)
        .describe(`Max rows (default 10, hard cap ${MAX_ROWS})`),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ project, category, search, key, limit }) => {
    const p = resolveProject(project);
    const cap = Math.min(limit, MAX_ROWS);

    const conditions: string[] = ["project = ?"];
    const params: (string | number)[] = [p];

    if (key) {
      conditions.push("key = ?");
      params.push(key);
    }
    if (category) {
      conditions.push("category = ?");
      params.push(category);
    }
    if (search) {
      conditions.push("(key LIKE ? OR value LIKE ?)");
      params.push(`%${search}%`, `%${search}%`);
    }

    const where = conditions.join(" AND ");

    const countRow = db
      .prepare(`SELECT COUNT(*) AS count FROM project_context WHERE ${where}`)
      .get(...params) as { count: number } | undefined;
    const totalCount = countRow?.count ?? 0;

    params.push(cap);
    const rows = db
      .prepare(
        `SELECT key, value, category, author, updated_at
         FROM project_context WHERE ${where}
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...params) as ContextRow[];

    if (key && rows.length === 1) {
      const r = rows[0];
      return text(`**${r.key}** (${r.category})\n\n${r.value}`);
    }

    if (rows.length === 0) return text("No entries matched.");

    let out = formatCompact(rows);
    if (totalCount > cap) {
      out += `\n\n_Showing ${cap} of ${totalCount}._`;
    }
    return text(out);
  }
);

// ─── Tool: Write Context ────────────────────────────────────────────────────

server.registerTool(
  "context_write",
  {
    title: "Write Project Context",
    description:
      "Store or update a context entry (upserts on project+category+key). Auto-detects current project if omitted.",
    inputSchema: {
      project: optionalProject,
      category: z
        .string()
        .min(1)
        .default("general")
        .describe("Category: decision, convention, sprint, dependency, bug, or general"),
      key: z.string().min(1).max(200).describe("Short key, e.g. 'auth-provider'"),
      value: z.string().min(1).describe("Content to store"),
      author: z.string().optional().describe("Who is recording this"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ project, category, key, value, author }) => {
    const p = resolveProject(project);
    stmts.upsert.run(p, category, key, value, author ?? null);
    return text(`Saved: ${p} → ${category}/${key}`);
  }
);

// ─── Tool: Delete Context ───────────────────────────────────────────────────

server.registerTool(
  "context_delete",
  {
    title: "Delete Project Context",
    description:
      "Remove a specific context entry. Auto-detects current project if omitted.",
    inputSchema: {
      project: optionalProject,
      category: z.string().min(1).describe("Category of the entry"),
      key: z.string().min(1).describe("Key to delete"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ project, category, key }) => {
    const p = resolveProject(project);
    const result = stmts.deleteEntry.run(p, category, key);
    return text(
      result.changes > 0
        ? `Deleted: ${p} → ${category}/${key}`
        : `Not found: ${category}/${key}`
    );
  }
);

// ─── Start Server ───────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`context-mcp-server v2 (db: ${DB_PATH}, project: ${detectProject()})`);
}

main().catch((error: unknown) => {
  console.error("Server error:", error);
  process.exit(1);
});
