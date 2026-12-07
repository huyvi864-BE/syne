<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/hero-light.svg" />
  <img alt="syne — Deterministic Architecture Engine" src="./assets/hero-light.svg" width="920" />
</picture>

<br /><br />

[![CI](https://img.shields.io/github/actions/workflow/status/huyvi864-BE/syne/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/huyvi864-BE/syne/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/syne-cli?style=flat-square&label=npm&color=0284c7)](https://www.npmjs.com/package/syne-cli)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a?style=flat-square)](https://nodejs.org/)
[![TypeScript ESM](https://img.shields.io/badge/TypeScript-ESM-3178c6?style=flat-square)](https://www.typescriptlang.org/)
[![LLM API Calls 0](https://img.shields.io/badge/LLM_API_Calls-0-16a34a?style=flat-square)](#why-syne)
[![License: MIT](https://img.shields.io/badge/license-MIT-475569?style=flat-square)](./LICENSE)

<p>
  <a href="#live-demo">Demo</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="#how-it-works">Architecture</a> &middot;
  <a href="#1-touch-onboarding--mcp-server-setup">MCP Setup</a> &middot;
  <a href="#cli-reference">CLI</a> &middot;
  <a href="#monorepo--custom-layer-gates">Layer Gates</a> &middot;
  <a href="#why-syne">Why syne?</a> &middot;
  <a href="#supported-stacks">Stacks</a>
</p>

</div>

---

## Live Demo

<p align="center">
  <img src="./assets/demo.svg" alt="syne-cli v0.3.0 live workflow terminal demo" width="920" />
</p>

<details>
<summary>Raw v0.3.0 output — <code>npx syne-cli scan .</code> on this repository</summary>

```text
$ npx syne-cli scan .

  ◆ syne scan  syne-cli (typescript)
  ──────────────────────────────────────────────────────────
  Scan Time   : 78ms
  Snapshot    : 4.36 KB / 15.00 KB budget
  Health      : 100/100 (Grade A)

  Architecture Inventory
    Files Scanned :   29    Modules :    8    Edges    :   20
    API Routes    :    0    Models  :    0    Services :    0
    Circular Deps :    0    Max In  :    6    Max Out  :    6

  Rule Checks
  ✓ No architecture violations detected.

  ✓ Snapshot : .syne/snapshot.json
  ✓ Diagrams : ARCHITECTURE.md
```

</details>

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <strong>Single-Pass Deterministic Scan</strong><br />
      Shared <code>ScanFileCache</code> reads each file once across all four scanners, emitting byte-identical <code>&lt;15 KB</code> JSON with <code>0</code> LLM calls.
    </td>
    <td width="50%" valign="top">
      <strong>Pinpoint Architecture Gates</strong><br />
      Reports exact <code>file:line -&gt; specifier</code> violation clues while excluding inline <code>{ type X }</code> imports from Tarjan SCC cycles.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Pre-Refactor Blast Radius</strong><br />
      Computes multi-hop reverse dependents, affected API routes, and entry points within <code>&lt;800</code> tokens before AI agents edit shared code.
    </td>
    <td width="50%" valign="top">
      <strong>Instant Local MCP Server</strong><br />
      Exposes <code>5</code> tools and <code>2</code> read-only resources over clean <code>stdio</code> backed by an auto-invalidated <code>2500ms</code> TTL cache.
    </td>
  </tr>
</table>

---

## Quick Start

Zero-install workflow via `npx`:

```bash
# 1-touch setup: creates syne.config.json, agent skills, and initial snapshot
npx syne-cli init --yes

# Enforce layer boundaries and cycle rules with file:line violation clues
npx syne-cli check

# Compute <800-token reverse-BFS Blast Radius before editing a module
npx syne-cli impact src/schema --markdown

# Compare live code against git baseline and pull targeted AI context
npx syne-cli diff --base main
npx syne-cli context src/core --live
```

Or install globally to invoke `syne` directly:

```bash
npm install -g syne-cli
syne init --yes
syne check
```

---

## How It Works

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/architecture-light.svg" />
  <img alt="syne v0.3.0 local-first architecture pipeline" src="./assets/architecture-light.svg" width="920" />
</picture>
</p>

<details>
<summary>View Mermaid source</summary>

```mermaid
flowchart LR
  Repo["Codebase / Monorepo (TS · JS · Python · Infra)"]
  Engine["syne Engine (ScanFileCache · 0 LLM Calls)"]
  Snap[".syne/snapshot.json (<15 KB)"]
  Docs["ARCHITECTURE.md (Mermaid)"]
  Gates["CI Gates (check · diff --base)"]
  MCP["Local MCP Server (stdio · 5 Tools · 2 Resources)"]
  Agents["Claude Code · Codex · Cursor · Antigravity"]

  Repo --> Engine
  Engine --> Snap
  Engine --> Docs
  Engine --> Gates
  Engine --> MCP
  MCP --> Agents
```

</details>

Core engineering guarantees in `v0.3.0`:

- **Deterministic & Offline:** Produces byte-identical `.syne/snapshot.json` across runs (`schemaVersion: "0.1"` compatible) with zero LLM API calls and zero telemetry.
- **Single-Pass Shared Cache:** `ScanFileCache` reads and comment-strips each discovered file at most once across all four scanners (`infra`, `routes`, `schema`, `imports`).
- **Zero Type-Only Cycle Noise:** Inline `import { type X }` and `export { type X }` without runtime bindings are classified as `type` edges and excluded from Tarjan SCC cycle detection.
- **Strict Secret Safety:** Honors `.gitignore` and `.syneignore` for faster discovery while parsing variable names strictly from `.env.example`, `.env.template`, and `.env.sample` — never reading real `.env` files.

---

## 1-Touch Onboarding & MCP Server Setup

Run `syne init` once at any repository root:

```bash
npx syne-cli init --agent all --yes
```

`syne init` prepares four pieces safely (existing files are preserved unless `--force` is passed):

1. Generates a tailored **`syne.config.json`** inferred from top-level modules or monorepo workspaces.
2. Installs Syne's AI workflow skill/rule into standard agent paths (`.agents/skills/syne/`, `.claude/skills/syne/`, `.codex/skills/syne/`, `.cursor/rules/syne.mdc`).
3. Automatically runs a baseline **`syne scan`** to generate `.syne/snapshot.json` and `ARCHITECTURE.md` (pass `--no-scan` to skip).
4. Outputs the ready-to-paste **`mcpServers`** JSON snippet:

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

> [!NOTE]
> You can start the server directly with `syne mcp --root /path/to/repo`. JSON-RPC frames travel strictly over `stdout` (`stderr` for diagnostics only), backed by an in-memory `2500ms` TTL scan cache invalidated on `syne_scan`.

### Built-in MCP Tools & Resources

| MCP Tool / Resource | Purpose | Token-Optimized Output |
| :--- | :--- | :--- |
| **`syne_scan`** | Scans codebase and writes `.syne/snapshot.json` + `ARCHITECTURE.md` | Metrics, health score, top hubs, and rule `locations` |
| **`syne_check`** | Evaluates built-in and `syne.config.json` architecture rules | Health score + violations with `file:line -> specifier` |
| **`syne_diff`** | Detects `breaking`, `structural`, and `minor` architecture drift | Drift items (`baseRef` git ref or snapshot) + metric deltas |
| **`syne_context`** | Resolves workspace, module, route, model, or service exact-first | `<800`-token N-hop Markdown or JSON context slice |
| **`syne_impact`** | Runs cycle-safe reverse BFS before refactoring shared code | `<800`-token risk level, dependents, routes & entries |
| **`syne://snapshot`** *(resource)* | Read-only baseline `.syne/snapshot.json` snapshot | Canonical JSON (`application/json`) |
| **`syne://architecture`** *(resource)* | Read-only generated `ARCHITECTURE.md` document | Mermaid Container & Module graphs (`text/markdown`) |

---

## CLI Reference

| Command | Purpose | Key Flags |
| :--- | :--- | :--- |
| **`syne init [path]`** | Onboard repo, install agent skills, print MCP JSON, run baseline scan | `--agent <antigravity\|claude\|cursor\|codex\|all>`, `--yes`, `--force`, `--no-scan`, `--json` |
| **`syne scan [path]`** | Extract codebase graph into `.syne/snapshot.json` and `ARCHITECTURE.md` | `--group-by <layer\|domain\|workspace>`, `--max-depth <n>`, `--format <json\|mermaid\|both>`, `--dry-run`, `--json` |
| **`syne check [path]`** | Score architectural health (`0–100`) and enforce layer/cycle gates | `--live`, `--strict`, `--config <file>`, `--snapshot <file>`, `--json` |
| **`syne impact <target>`** | Compute multi-hop reverse Blast Radius for a refactor target | `--depth <n>`, `--markdown`, `--json`, `--live`, `--snapshot <file>` |
| **`syne context <target>`** | Extract a compact N-hop architectural slice around a target | `--depth <n>`, `--max-tokens <n>`, `--format <markdown\|json>`, `--live`, `--snapshot <file>` |
| **`syne diff [path]`** | Detect drift against persisted snapshot or a git ref baseline | `--base <gitRef>`, `--fail-on-drift`, `--snapshot <file>`, `--json` |
| **`syne mcp`** | Start the local stdio MCP server (`5` tools, `2` resources) | `--root <dir>` |

### Blast Radius Example

Run `syne impact <target>` before modifying shared modules, workspace packages (`@acme/db`), API routes, or schema models:

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/blast-radius-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/blast-radius-light.svg" />
  <img alt="syne impact src/scanners blast radius radar visualization" src="./assets/blast-radius-light.svg" width="920" />
</picture>
</p>

<details>
<summary>Raw v0.3.0 CLI output — <code>npx syne-cli impact src/scanners</code></summary>

```text
$ npx syne-cli impact src/scanners

  ◆ syne impact  src/scanners (module)
  ──────────────────────────────────────────────────────────
  Risk Level  : CRITICAL
  Reason      : Blast radius reaches 75% (>=60%): 6/8 modules (75%), 0/0 routes (0%)
  Depth       : 3
  Seeds       : src/scanners
  Blast Radius: 6/8 modules (75%), 3 direct, 2 transitive

  Direct Dependents (hop 1)
    - src [app] [entry]
    - src/config [infra]
    - src/core [domain]

  Transitive Dependents (hop 2..3)
    - src/mcp [hop 2, app] [entry] (src/mcp -> src/config -> src/scanners)
    - src/renderers [hop 2, app] (src/renderers -> src/core -> src/scanners)

  Affected Entry Points (2)
    - src
    - src/mcp
```

</details>

---

## Monorepo & Custom Layer Gates

`syne` automatically detects **`pnpm-workspace.yaml`** and **`package.json` `workspaces`**, maps cross-package imports (including subpath exports and sub-package `entryPoints`), and resolves `tsconfig.json` / `jsconfig.json` per workspace.

Configure architectural boundaries, ignore globs, depth bounds, and fan-in/fan-out thresholds in `syne.config.json`:

```json
{
  "ignore": ["**/generated/**"],
  "maxDepth": 2,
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
        "message": "UI layer must not import database layer directly"
      }
    ]
  }
}
```

Test custom boundary enforcement on the included monorepo fixture:

```bash
npx syne-cli check examples/monorepo-turbo
```

> [!TIP]
> Violations on `no-circular-deps`, `layer-boundaries`, and `forbidden-imports` print pinpoint `↳ fromFile:line -> specifier (toFile)` clues in both CLI and MCP outputs so fixes take seconds.

<details>
<summary>GitHub Actions CI Gate workflow (strict rules + PR drift check)</summary>

```yaml
name: Architecture Gate

on:
  pull_request:
    branches: [main]

jobs:
  architecture:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npx syne-cli check --live --strict
      - run: npx syne-cli diff --base origin/main --fail-on-drift
```

</details>

---

## Why `syne`?

| Capability | `syne` (CLI + MCP + Skill) | Manual AI Repo Scanning | Hand-Drawn Diagrams |
| :--- | :--- | :--- | :--- |
| **Speed (~200 files)** | **< 3s** (typically ~40–200ms) | 30–120s per prompt | Hours |
| **Determinism** | **100% byte-identical JSON** | Non-deterministic | Manual updates |
| **AI Context Cost** | **< 15 KB** snapshot / **< 800 tokens** slice | Burns 20k–100k+ tokens | N/A |
| **Pre-Refactor Safety** | **Multi-hop Blast Radius + CI Gates** | Guesswork | None |
| **Violation Precision** | **Exact `file:line -> specifier` clues** | Broad file-level hints | None |
| **Secret Safety** | **Strict** (reads `.env.example` keys only) | Risk of reading `.env` | Manual |

---

## Supported Stacks

| Layer | Supported Technologies & Patterns |
| :--- | :--- |
| **Monorepos & Modules** | `pnpm-workspace.yaml`, npm/Yarn `package.json` `workspaces`, cross-package imports, subpath exports, sub-package `entryPoints`, per-workspace `tsconfig.json` / `jsconfig.json` (`extends`, `baseUrl`, `paths`) |
| **Code & Imports** | TypeScript / JavaScript (ESM, CJS, dynamic `import()`, barrels, inline `{ type X }` classification), Python (`import`, `from ... import`, relative dots) |
| **API Routes** | Next.js App Router (`app/**/route.ts`), Express, Fastify, **Hono** (`basePath`, chained routes, cross-file `.route()`), **NestJS** (`@Controller` + HTTP decorators), FastAPI (`APIRouter`, `@app.get`, WebSocket) |
| **Data Models** | Prisma (`schema.prisma`), SQL DDL (`CREATE TABLE`, `FOREIGN KEY`, `REFERENCES`), **Drizzle ORM** (`pgTable` / `mysqlTable` / `sqliteTable`, `.references()`), **Mongoose** (`new Schema`, `mongoose.model`, `ref`), **SQLAlchemy** (`__tablename__`, `Column`, `Mapped` / `mapped_column`, `ForeignKey`) |
| **Infrastructure** | `docker-compose*.yml`, `Dockerfile`, `package.json`, `requirements.txt`, `pyproject.toml`, `.env.example` / `.env.template` / `.env.sample` (key names only) |

---

## License

[MIT](./LICENSE) © Vi Quang Huy
