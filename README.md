# syne

**Sync real codebase architecture into deterministic AI snapshots, blast-radius reports, custom layer gates, and an instant MCP server — locally in milliseconds.**

[![npm version](https://img.shields.io/npm/v/syne-cli.svg)](https://www.npmjs.com/package/syne-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178c6.svg)](https://www.typescriptlang.org/)
[![Local-First](https://img.shields.io/badge/LLM_API_Calls-0-success.svg)](#why-syne)

---

## Live Demo & Real Output

![syne-cli terminal demo](https://raw.githubusercontent.com/huyvi864-BE/syne/main/docs/assets/demo.gif)

Real output captured locally on **`syne-cli`** and **`examples/fastapi-docker`**:

```text
$ npx syne-cli scan .

  ◆ syne scan  syne-cli (typescript)
  ──────────────────────────────────────────────────────────
  Scan Time   : 122ms
  Snapshot    : 3.35 KB / 15.00 KB budget
  Health      : 100/100 (Grade A)

  Architecture Inventory
    Files Scanned :   25    Modules :    7    Edges    :   13
    API Routes    :    0    Models  :    0    Services :    0
    Circular Deps :    0    Max In  :    5    Max Out  :    5

  Rule Checks
  ✓ No architecture violations detected.

  ✓ Snapshot : .syne/snapshot.json
  ✓ Diagrams : ARCHITECTURE.md
```

---

## Quick Start

Run zero-install via `npx`:

```bash
npx syne-cli init --yes                                # 1-touch setup + baseline .syne/snapshot.json & ARCHITECTURE.md
npx syne-cli check                                     # Verify layer boundaries & rules (with exact file:line locations)
npx syne-cli impact src/schema --markdown              # Compute <800-token multi-hop Blast Radius before refactoring
npx syne-cli diff --base main && npx syne-cli context src/core --live  # Compare vs git ref or extract fresh AI context
```

Or install globally to invoke `syne` directly:

```bash
npm install -g syne-cli
syne init && syne scan && syne check
```

---

## 1-Touch Onboarding & MCP Server Setup

Run `syne init` once in any repository:

```bash
npx syne-cli init --agent all --yes
```

`syne init` safely initializes onboarding and immediately prepares your repo (never overwriting existing files unless `--force` is passed):
1. Generates a tailored **`syne.config.json`** detecting your repository folders or monorepo workspaces.
2. Installs Syne's AI workflow skill/rule into standard agent locations (`.agents/skills/syne/`, `.claude/skills/syne/`, `.codex/skills/syne/`, `.cursor/rules/syne.mdc`).
3. Automatically runs an initial **`syne scan`** to generate `.syne/snapshot.json` and `ARCHITECTURE.md` (pass `--no-scan` to skip).
4. Prints the ready-to-paste **`mcpServers`** JSON config:

```json
{
  "mcpServers": {
    "syne": {
      "command": "npx",
      "args": ["-y", "syne-cli", "mcp"]
    }
  }
}
```

> Or run `syne mcp --root /path/to/repo` over stdio directly. All protocol frames stay strictly on `stdout` (`stderr` for diagnostics only).

### Built-in MCP Tools & Resources

| MCP Tool / Resource | Purpose | Token-Optimized Output |
| :--- | :--- | :--- |
| **`syne_scan`** | Scans codebase and updates `.syne/snapshot.json` + `ARCHITECTURE.md` | Compact metrics, health score, top hubs & rule issues (`locations`) |
| **`syne_check`** | Evaluates built-in + `syne.config.json` custom layer rules | Health score + violations with exact `file:line -> specifier` clues |
| **`syne_diff`** | Detects `breaking`, `structural`, and `minor` drift vs snapshot or `baseRef` git ref | Concise drift items + workspace/metric deltas |
| **`syne_context`** | Extracts N-hop neighborhood around a workspace, module, route, model, or service | `<800`-token Markdown or JSON slice |
| **`syne_impact`** | Computes reverse-BFS Blast Radius before editing code | `<800`-token risk level, dependents, affected routes & entry points |
| **`syne://snapshot`** *(resource)* | Read-only `.syne/snapshot.json` architectural snapshot | Canonical JSON (`application/json`) |
| **`syne://architecture`** *(resource)* | Read-only `ARCHITECTURE.md` diagrams document | Mermaid Container & Module graphs (`text/markdown`) |

---

## Blast Radius Analysis (`syne impact`)

Before modifying a shared package, schema model, or core module, run `syne impact <target>` (accepts module IDs, file paths, workspace names like `@acme/db`, API routes, or data model names):

```text
$ npx syne-cli impact src/scanners

  ◆ syne impact  src/scanners (module)
  ──────────────────────────────────────────────────────────
  Risk Level  : CRITICAL
  Reason      : Blast radius reaches 71.4% (>=60%): 5/7 modules (71.4%), 0/0 routes (0%)
  Depth       : 3
  Seeds       : src/scanners
  Blast Radius: 5/7 modules (71.4%), 3 direct, 1 transitive

  Direct Dependents (hop 1)
    - src [app] [entry]
    - src/config [infra]
    - src/core [domain]

  Transitive Dependents (hop 2..3)
    - src/renderers [hop 2, app] (src/renderers -> src/core -> src/scanners)

  Affected Entry Points (1)
    - src
```

Supports `--depth <n>` (default `3`, cycle-safe reverse BFS), `--markdown` (`<800` tokens for LLMs), `--json`, and `--live`.

---

## Monorepo & Custom Layer Rules (`syne.config.json`)

`syne` automatically detects **`pnpm-workspace.yaml`** and **`package.json` `workspaces`**, maps cross-package imports (including subpath exports), and loads `tsconfig.json` / `jsconfig.json` per workspace.

Create `syne.config.json` (or run `syne init`) to define architecture layers, forbidden cross-layer imports, custom thresholds, or ignore globs:

```json
{
  "ignore": ["**/generated/**"],
  "thresholds": {
    "maxFanIn": 8,
    "maxOut": 10,
    "snapshotBudgetKb": 15
  },
  "layers": {
    "web": ["apps/web/**"],
    "ui": ["packages/ui/**"],
    "db": ["packages/db/**"]
  },
  "rules": {
    "forbiddenImports": [
      {
        "from": "ui",
        "to": "db",
        "severity": "error",
        "message": "UI layer (packages/ui) must not import database layer (packages/db) directly"
      }
    ]
  }
}
```

Try the included monorepo example:

```bash
npx syne-cli check examples/monorepo-turbo
```

---

## Why `syne`?

| Capability | `syne` (CLI + MCP + Skill) | Manual AI Repo Scanning | Hand-Drawn Diagrams |
| :--- | :--- | :--- | :--- |
| **Speed (~200 files)** | **< 3s** (typically ~50–300ms) | 30–120s per prompt | Hours |
| **Determinism** | **100% byte-identical JSON** | Non-deterministic | Manual updates |
| **AI Context Cost** | **< 15 KB** snapshot / **< 800 tokens** slice | Burns 20k–100k+ tokens | N/A |
| **Pre-Refactor Safety** | **Multi-hop Blast Radius + CI Gates** | Guesswork | None |
| **Secret Safety** | **Strict** (reads `.env.example` keys only) | Risk of reading `.env` | Manual |

---

## Supported Stacks (v0.3)

- **Monorepos & Workspaces:** `pnpm-workspace.yaml`, npm/Yarn `package.json` `workspaces`, cross-package edge resolution, per-workspace `tsconfig.json` / `jsconfig.json` (`extends`, `baseUrl`, `paths`)
- **Code & Imports:** TypeScript / JavaScript (ESM, CJS, aliases, barrels), Python (`import`, `from ... import`)
- **API Routes:** Next.js App Router (`app/api/**/route.ts`), Express, Fastify, **Hono** (`basePath`, chained routes, `.route` sub-apps), **NestJS** (`@Controller` + HTTP method decorators), FastAPI (`APIRouter`, `@app.get`, WebSocket)
- **Data Models:** Prisma (`schema.prisma`), SQL DDL (`CREATE TABLE`, `FOREIGN KEY`, `REFERENCES`), **Drizzle ORM** (`pgTable`/`mysqlTable`/`sqliteTable`, `.references()`), **Mongoose** (`new Schema`, `mongoose.model`, `ref`), **SQLAlchemy** (`__tablename__`, `Column`, `Mapped`/`mapped_column`, `ForeignKey`)
- **Infrastructure:** `docker-compose*.yml`, `Dockerfile`, `package.json`, `requirements.txt`, `pyproject.toml`, `.env.example` (key names only)

## License

[MIT](./LICENSE) © Vi Quang Huy
