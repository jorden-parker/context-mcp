# context-mcp-server v2

A token-efficient MCP server for shared project context. One server, one database, all your projects — auto-detects which project you're in from git.

## How It Works

- **One central database** at `~/.context/context.db` stores context for all projects
- **Auto-detects project** from the git repo name and branch (e.g. `demo-app/feature/auth`)
- **Branch/worktree aware** — each branch gets its own context namespace automatically
- **Cross-project queries** — omit the project field to use auto-detect, or pass a specific project to query another

## Setup

### 1. Install

```bash
cd context-mcp
bun install
```

No build step — Bun runs TypeScript directly.

### 2. Register with Claude Code (user-scoped)

```bash
claude mcp add context-db --scope user -- bun run /path/to/context-mcp/src/index.ts
```

This makes it available in all your projects.

### 3. Install the slash commands

Copy the command files into your user-level Claude commands directory:

```bash
mkdir -p ~/.claude/commands
cp claude-commands/*.md ~/.claude/commands/
```

This gives you three commands in every session:

- `/user:load-context` — load context at session start
- `/user:save-and-compact` — save context then compact
- `/user:save-and-clear` — save context then clear

### 4. Add context instructions to your project

Copy the CLAUDE.md template into your project (or merge it with your existing one):

```bash
cat CLAUDE.md.template >> /path/to/your/project/CLAUDE.md
```

This tells Claude to automatically save important context before compacting or clearing.

## Usage

### Starting a session

```
> /user:load-context
```

Claude reads your project context and tells you what's there.

### During a session

Claude auto-saves decisions and context as instructed by CLAUDE.md. You can also save manually:

```
> Save a decision: we're using server components for the dashboard
```

Claude will call `context_write` with `category: decision` and auto-detect the project.

### Ending a session

```
> /user:save-and-compact
```

or

```
> /user:save-and-clear
```

Claude reviews the session, saves anything important, then compacts/clears.

### Querying another project's context

```
> Use context_summary for project "shelf-awareness/main"
```

## Tools

| Tool | Purpose | Token Cost |
|---|---|---|
| `context_projects` | List all projects in the database | Very low |
| `context_categories` | Category counts for current project | Very low |
| `context_summary` | Overview with recent entries | Low |
| `context_query` | Targeted retrieval with filters | Medium (capped) |
| `context_write` | Store/update an entry | Minimal |
| `context_delete` | Remove an entry | Minimal |

All tools auto-detect the current project. Pass `project` explicitly only when you need to query a different one.

## Configuration

| Setting | Default | Description |
|---|---|---|
| `CONTEXT_DB_PATH` env var | `~/.context/context.db` | Database location |
| `MAX_ROWS` in source | 20 | Hard cap on query results |
| `SUMMARY_LIMIT` in source | 5 | Entries per category in summaries |
| `VALUE_TRUNCATE_LENGTH` in source | 300 | Truncation limit in list views |

## Removing

```bash
claude mcp remove context-db --scope user
rm ~/.claude/commands/save-and-compact.md
rm ~/.claude/commands/save-and-clear.md
rm ~/.claude/commands/load-context.md
```

Database stays at `~/.context/context.db` until you delete it manually.
