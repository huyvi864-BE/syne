# syne — System Map Engine (v0.1 Technical Specification)

## 1. Overview & v0.1 Scope Guard

`syne` (System Map Engine) is a fast, local-first CLI (`npx syne`) paired with an Agent Skill (`SKILL.md`) that extracts actual system architecture from a codebase into a compact, deterministic `.syne/snapshot.json` and readable Mermaid diagrams, detects architecture drift, enforces architectural rules, and supplies token-efficient context slices to AI coding agents.

### v0.1 Scope Guard
- **Included:**
  - Local static scanners for **TypeScript / JavaScript** and **Python** (FastAPI routes & module imports) repositories plus declarative config and schema files (`docker-compose*.yml`, `Dockerfile`, `.env.example`, `package.json`, `tsconfig.json`, `requirements.txt`, `pyproject.toml`, Prisma, SQL).
  - Deterministic snapshot serialization, drift diffing, rule evaluation, anti-clutter Mermaid rendering, terminal summaries, and sub-graph context extraction.
- **Excluded in v0.1:**
  - No web UI, HTTP server, or interactive browser dashboard.
  - No LLM API calls (OpenAI, Gemini, etc.), prompts, or network requests inside the CLI.
  - No multi-language AST/parser support beyond TypeScript/JavaScript and Python (Go, Java, Rust, etc. are out of scope for v0.1).
  - No usage telemetry or background daemons.
  - No heavy compiler/AST frameworks (such as `ts-morph` or full `typescript` program typechecking).

### Security Contract
- **Never read secret values from `.env` or `.env.*` files.**
- Environment scanning inspects only template files (`.env.example`, `.env.template`, `.env.sample`) and extracts **key names only** (`infra.envKeys`), stripping values and comments.
- Container/infrastructure config scanning (`docker-compose*.yml`, `compose*.yml`) extracts **structural metadata only** (`id`, `name`, `kind`, `image`, `ports`, `dependsOn`) and environment **key names** — never secret values or inline credentials.

---

## 2. `.syne/snapshot.json` Data Structure & Size Budget

### 2.1 `<15KB` Size Budget Strategy
To keep `.syne/snapshot.json` under **15KB (15,360 bytes)** on medium repositories (~200 source files), the snapshot follows five compaction rules:
1. **Module-level aggregation by default (`granularity: "module"`):** Groups files into logical modules/directories with a `files` count rather than emitting every file-to-file edge.
2. **Compact field names & optional omission:** Optional fields (`packageManager`, `handler`, `framework`, `collapsedDepth`, `image`, `ports`, `dependsOn`, `field`, `key`, `nullable`, `domain`) are omitted when unknown or empty.
3. **Structural signatures only:** No source snippets, docstrings, AST spans, or column ranges.
4. **No volatile timestamps or self-referential byte counters:** `generatedAt` is omitted so consecutive scans remain byte-identical; `snapshotBytes` is measured by the CLI on serialization rather than stored inside the JSON document.
5. **Deduplicated key sets:** `languages`, `frameworks`, `envKeys`, `ports`, and `dependsOn` are stored as unique sorted lists.

### 2.2 Canonical Schema (`schemaVersion: "0.1"`)
All fields map 1:1 to `SnapshotSchema` in [`src/schema/snapshot.ts`](../src/schema/snapshot.ts).

| Top-level Key | Type | Description |
| :--- | :--- | :--- |
| `schemaVersion` | `"0.1"` | Fixed schema version literal for v0.1 compatibility. |
| `meta` | `SnapshotMeta` | `{ name, languages, frameworks, packageManager? }` |
| `infra` | `InfraInfo` | `{ services, envKeys, externalDeps }` |
| `routes` | `RouteEntry[]` | Discovered HTTP/WebSocket endpoints. |
| `dataModels` | `DataModel[]` | Discovered database tables, ORM models, collections, schemas, or enums. |
| `moduleGraph` | `ModuleGraph` | `{ granularity, collapsedDepth?, nodes, edges }` |
| `metrics` | `SnapshotMetrics` | Summary counts and coupling bounds for fast checks and drift tracking. |

#### Field Details
- **`meta` (`SnapshotMeta`)**:
  - `name`: string
  - `languages`: `string[]` (e.g., `["typescript"]`)
  - `frameworks`: `string[]` (e.g., `["express", "prisma"]`)
  - `packageManager?`: `"npm" | "pnpm" | "yarn" | "bun" | string`
- **`infra` (`InfraInfo`)**:
  - `services`: `{ id, name, kind, source, image?, ports?, dependsOn? }[]`
    - `kind`: `"app" | "database" | "cache" | "queue" | "storage" | "proxy" | "other"`
  - `envKeys`: `string[]` (key names only, extracted from `.env.example` / `.env.template`)
  - `externalDeps`: `{ name, category, version? }[]`
    - `category`: `"db" | "cache" | "queue" | "http" | "auth" | "ai" | "framework" | "other"`
- **`routes` (`RouteEntry[]`)**:
  - `{ method, path, module, file, handler?, framework? }`
  - `method`: `"GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD" | "ALL" | "WS"`
- **`dataModels` (`DataModel[]`)**:
  - `{ name, kind, fields, relations, source }`
  - `kind`: `"table" | "model" | "collection" | "schema" | "enum"`
  - `fields`: `{ name, type, key?: "pk" | "fk" | "unique", nullable?: boolean }[]`
  - `relations`: `{ target, kind: "1:1" | "1:N" | "N:1" | "N:M", field? }[]`
- **`moduleGraph` (`ModuleGraph`)**:
  - `granularity`: `"module" | "file"` (defaults to `"module"`)
  - `collapsedDepth?`: non-negative integer indicating active directory collapse depth
  - `nodes`: `{ id, path, layer, files, fanIn, fanOut, domain? }[]`
    - `layer`: `"api" | "app" | "domain" | "data" | "infra" | "ui" | "shared" | "unknown"`
  - `edges`: `{ from, to, kind: "import" | "dynamic" | "type", weight: number }[]`
- **`metrics` (`SnapshotMetrics`)**:
  - `{ filesScanned, modules, routes, models, services, edges, circularDeps, orphanModules, maxFanIn, maxFanOut }`

### 2.3 Determinism & Canonicalization Rules
Running `syne scan` twice on an unchanged repository MUST produce byte-identical output:
1. **POSIX Path Normalization:** Every file/directory path (`source`, `file`, `path`) uses forward slashes `/` with no leading `./` or trailing `/` (except root `"."`).
2. **ASCII Code-Point Sorting:** Every array is sorted using deterministic ASCII code-point comparison (`a < b ? -1 : a > b ? 1 : 0`), never OS/locale-sensitive `localeCompare`.
3. **Compound Sort Keys:**
   - `meta.languages`, `meta.frameworks`, `infra.envKeys`: deduplicated ascending string order.
   - `infra.services`: `(id, name, source)`; inner `ports` sorted ascending numeric; inner `dependsOn` deduplicated ascending string.
   - `infra.externalDeps`: `(name, category)`.
   - `routes`: `(path, method, module, file)`.
   - `dataModels`: `(name, source)`; inner `fields` by `(name, type)`; inner `relations` by `(target, kind, field ?? "")`.
   - `moduleGraph.nodes`: `(id, path)`.
   - `moduleGraph.edges`: `(from, to, kind)`.
4. **Canonical JSON Encoding:** 2-space indentation with a single trailing newline (`\n`).

### 2.4 Compact Example (`.syne/snapshot.json`)
```json
{
  "schemaVersion": "0.1",
  "meta": {
    "name": "acme-api",
    "languages": ["typescript"],
    "frameworks": ["fastify", "prisma"],
    "packageManager": "pnpm"
  },
  "infra": {
    "services": [
      {
        "id": "postgres",
        "name": "postgres",
        "kind": "database",
        "source": "docker-compose.yml",
        "image": "postgres:16-alpine",
        "ports": [5432]
      },
      {
        "id": "redis",
        "name": "redis",
        "kind": "cache",
        "source": "docker-compose.yml",
        "image": "redis:7-alpine",
        "ports": [6379]
      }
    ],
    "envKeys": ["DATABASE_URL", "JWT_SECRET", "REDIS_URL"],
    "externalDeps": [
      { "name": "fastify", "category": "framework", "version": "^5.0.0" },
      { "name": "prisma", "category": "db", "version": "^6.0.0" }
    ]
  },
  "routes": [
    {
      "method": "GET",
      "path": "/api/orders",
      "module": "orders/routes",
      "file": "src/orders/routes.ts",
      "handler": "listOrders",
      "framework": "fastify"
    }
  ],
  "dataModels": [
    {
      "name": "Order",
      "kind": "model",
      "fields": [
        { "name": "id", "type": "String", "key": "pk" },
        { "name": "totalCents", "type": "Int" },
        { "name": "userId", "type": "String", "key": "fk" }
      ],
      "relations": [
        { "target": "User", "kind": "N:1", "field": "userId" }
      ],
      "source": "prisma/schema.prisma"
    }
  ],
  "moduleGraph": {
    "granularity": "module",
    "collapsedDepth": 2,
    "nodes": [
      { "id": "orders/routes", "path": "src/orders", "layer": "api", "files": 2, "fanIn": 1, "fanOut": 2, "domain": "orders" },
      { "id": "orders/service", "path": "src/orders", "layer": "domain", "files": 3, "fanIn": 2, "fanOut": 1, "domain": "orders" }
    ],
    "edges": [
      { "from": "orders/routes", "to": "orders/service", "kind": "import", "weight": 2 }
    ]
  },
  "metrics": {
    "filesScanned": 42,
    "modules": 2,
    "routes": 1,
    "models": 1,
    "services": 2,
    "edges": 1,
    "circularDeps": 0,
    "orphanModules": 0,
    "maxFanIn": 2,
    "maxFanOut": 2
  }
}
```

---

## 3. CLI Command Specifications

The CLI binary `syne` exposes four subcommands via `commander`.

### 3.1 `syne scan [path]`
Scans a repository (defaulting to `.`) to extract infrastructure, routes, data models, and the module dependency graph, emitting `.syne/snapshot.json` and `ARCHITECTURE.md` (with System Container + Module Dependency Mermaid diagrams).

- **Flags:**
  - `-o, --out <path>` — Snapshot output file or directory (default: `.syne/snapshot.json`).
  - `--doc <file>` — Markdown architecture document path (default: `ARCHITECTURE.md`).
  - `--no-doc` — Skip generating `ARCHITECTURE.md`.
  - `-f, --format <json|mermaid|both>` — Output format(s) to generate (default: `both`).
  - `--max-depth <n>` — Maximum directory collapse depth when aggregating modules/Mermaid nodes.
  - `--json` — Print machine-readable scan summary metadata to `stdout`.
  - `--dry-run` — Execute full scan and validation without writing files to disk.
- **Behavior:**
  - Serializes canonical JSON and measures byte size (`Buffer.byteLength`).
  - Emits a warning if snapshot size exceeds the `15,360` byte budget.
- **Exit Codes:**
  - `0` — Scan completed cleanly.
  - `1` — Invalid arguments, unreadable target directory, or schema validation failure.

### 3.2 `syne diff [path]`
Detects **Architecture Drift** by comparing the persisted `.syne/snapshot.json` against a fresh in-memory scan of `[path]`.

- **Flags:**
  - `-s, --snapshot <file>` — Path to baseline snapshot (default: `.syne/snapshot.json`).
  - `--json` — Emit structured `DriftReport` JSON to `stdout`.
  - `--fail-on-drift` — Exit with code `1` when any drift item is detected (for CI gates).
- **Behavior:**
  - Computes deterministic added, removed, and modified entries across `infra`, `routes`, `dataModels`, `moduleGraph`, and `metrics`, classifying each `DriftItem.risk` as `breaking`, `structural`, or `minor`.
  - Returns `status: "clean"` or `status: "drift"`.
- **Exit Codes:**
  - `0` — Clean (or non-breaking drift without `--fail-on-drift`).
  - `1` — Breaking drift detected, any drift with `--fail-on-drift`, missing snapshot, or runtime error.

### 3.3 `syne check [path]`
Evaluates built-in and custom architecture rules against `.syne/snapshot.json` (or a live scan when `--live` is passed).

- **Flags:**
  - `-c, --config <file>` — Path to rules configuration (default: `.syne/rules.json`, optional).
  - `-s, --snapshot <file>` — Snapshot file to evaluate (default: `.syne/snapshot.json`).
  - `--live` — Run a fresh in-memory scan instead of reading the persisted snapshot file.
  - `--json` — Emit structured `CheckResult` JSON to `stdout`.
  - `--strict` — Treat `warn`-severity violations as failing checks (exit code `1`).
- **Built-in Rules:**
  - `no-circular-deps` — Flags strongly connected module cycles (`circularDeps > 0`).
  - `no-god-modules` — Flags high-centrality God modules exceeding `maxFanIn` (default: `8`).
  - `layer-boundaries` — Enforces directional layer rules (e.g., `ui` must not import `data`/`infra`, `domain` must not import `ui`/`api`, `data` must not import `ui`/`api`).
  - `max-fan-out` — Flags modules exceeding the configured fan-out threshold.
  - `no-orphan-modules` — Flags isolated modules (`fanIn === 0 && fanOut === 0`) outside designated entrypoints.
  - `snapshot-size-budget` — Warns when `.syne/snapshot.json` exceeds `15,360` bytes.
- **Exit Codes:**
  - `0` — All checks passed (and no warnings when `--strict` is set).
  - `1` — One or more `error` violations (or `warn` violations under `--strict`), invalid config, or runtime error.

### 3.4 `syne context <target> [path]`
Extracts a focused, token-budgeted architectural context slice for AI agents directly from `.syne/snapshot.json` without rescanning the codebase.

- **Arguments & Flags:**
  - `<target>` — Module ID/path, source file name/stem, route path (e.g. `/api/orders`), data model name (e.g. `Order`), or infra service ID/name.
  - `-s, --snapshot <file>` — Snapshot file to query (default: `.syne/snapshot.json`).
  - `-d, --depth <n>` — BFS neighborhood hop radius (default: `1`, clamped to max `3`).
  - `-f, --format <markdown|json>` — Output format (default: `markdown`).
  - `--max-tokens <n>` — Approximate token ceiling for the rendered context bundle (default: `800`).
- **Behavior:**
  - Resolves `<target>` deterministically against nodes, routes, models, services, and file stems.
  - Collects N-hop incoming/outgoing dependencies, attached routes, referenced data models, and connected infra services.
  - Renders a focused mini Mermaid diagram plus compact structured markdown/JSON constrained to `--max-tokens`.
- **Exit Codes:**
  - `0` — Target resolved and context emitted.
  - `1` — Snapshot missing/invalid or `<target>` could not be resolved.

---

## 4. Anti-Clutter Mermaid Rendering Rules

To keep generated `.syne/architecture.mmd` diagrams legible even on large repositories:

1. **Grouping & Semantic Shapes:**
   - Default grouping organizes module nodes into `subgraph`s by `layer` (`api`, `app`, `domain`, `data`, `infra`, `ui`, `shared`, `unknown`), or by `domain` when `--group-by domain` is selected.
   - Infrastructure services render inside a dedicated `Infrastructure` `subgraph` with semantic Mermaid node shapes:
     - Cylinders `id[("name")]` for `database` and `storage`.
     - Stadiums `id(["name"])` for `cache` and `queue`.
     - Rectangles `id["name"]` for `app`, `proxy`, and `other`.
2. **Complexity Budgets (Defaults):**
   - `maxNodes = 25`
   - `maxEdges = 45`
   - `maxDepth = 2`
3. **Progressive Folding Rules (Applied in Order When Over Budget):**
   - **Step A — Path Depth Folding:** Collapse leaf module paths deeper than `maxDepth` upward by 1 directory segment, summing `files` counts and combining parallel edges by summing `weight`.
   - **Step B — Low-Degree Leaf Aggregation:** If node or edge count still exceeds budget, fold the lowest-degree leaf nodes per `subgraph` into a single summary node (e.g., `"+N other modules"`).
   - **Step C — Ubiquitous Utility Suppression:** Any module imported by `> 60%` of sibling modules (e.g., `shared/logger`, `shared/types`) is excluded from dense cross-mesh arrows and documented in a Mermaid footnote comment (`%% Shared utilities omitted from edges: ...`).
4. **Safe Deterministic Identifiers:**
   - All node IDs are sanitized to `n_<ascii_slug>` (lowercase alphanumeric + underscores) so paths (`/`, `@`, `-`, `.`) and Mermaid reserved keywords (`end`, `graph`, `subgraph`, `class`, `style`) never cause syntax errors.
   - Display labels are always double-quoted with escaped quotes (e.g., `n_core_graph["core/graph (3 files)"]`).
5. **Cycle Highlighting:**
   - Edges belonging to Strongly Connected Components (`size > 1`) render as dashed arrows (`-.->`) and receive explicit `linkStyle` highlighting so circular dependencies stand out visually.

---

## 5. Performance Criteria & Lightweight Parsing Strategy

### 5.1 Speed Budget
- **Hard SLA:** `< 3.0s` total execution on a medium repository (~200 source files).
- **Design Target (~1.0s end-to-end on 200 files):**
  - File discovery (`fast-glob`): `< 150ms`
  - Bounded-concurrency file reads (concurrency limit 16–32): `< 200ms`
  - Parallel/pipelined scanners (`infra`, `routes`, `schema`, `imports`): `< 600ms`
  - Module aggregation, Tarjan SCC cycle detection, metrics & ASCII sorting: `< 50ms`
  - Mermaid/JSON rendering & disk write: `< 50ms`

### 5.2 Filtering & Guardrails
- Always exclude vendor/generated/cache directories: `node_modules`, `.git`, `dist`, `build`, `coverage`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.cache`, `.syne`.
- Skip non-source assets and individual files larger than `512KB` (e.g., bundled artifacts, lockfiles).

### 5.3 Lightweight Parsing Strategy (No `ts-morph`)
- **Discovery:** `fast-glob` with single-pass pattern lists and ignore globs.
- **Infrastructure & Config:** `yaml` package for `docker-compose*.yml` and workspace configs; line-oriented key-only parser for `.env.example`; JSON parsing for `package.json` and `tsconfig.json`.
- **Module Imports (`src/scanners/imports.ts`):**
  - Use `es-module-lexer` (fast WASM lexer) for `.js`, `.mjs`, `.cjs`, `.jsx` files.
  - For `.ts`, `.tsx`, `.mts`, `.cts`, apply a lightweight comment-stripping pre-pass + lexical import/export extractor (capturing static `import`, `import type`, `export ... from`, dynamic `import(...)`, and `require(...)`) paired with a `tsconfig.json` `paths`/`baseUrl` resolver — avoiding `ts-morph` or full `typescript` compiler instantiation in v0.1.
- **Routes & Schemas (`src/scanners/routes.ts`, `src/scanners/schema.ts`):**
  - Comment-aware structured regex/state-machine extractors targeting high-signal conventions (Express/Fastify/Hono router calls, NestJS decorators, Next.js App Router `route.ts`; Prisma `model`/`enum`, Drizzle `pgTable`/`mysqlTable`/`sqliteTable`, SQL `CREATE TABLE`).

---

## 6. Project & Module Layout

```text
syne/
├── AGENTS.md                   # Engineering rules & verification protocol
├── docs/
│   └── SPEC.md                 # v0.1 technical specification
├── package.json                # ESM package, binary entry ("syne"), dependencies
├── tsconfig.json               # Strict TS config (ESNext + Bundler resolution)
├── tsconfig.build.json         # Declaration emission config (`tsc -p tsconfig.build.json`)
├── tsup.config.ts              # ESM bundle build (tsup); .d.ts emitted via tsc -p tsconfig.build.json
├── vitest.config.ts            # Unit test runner config
├── src/
│   ├── cli.ts                  # Commander CLI definition (scan, diff, check, context, impact, init, mcp)
│   ├── index.ts                # Public library exports
│   ├── config/
│   │   └── load.ts             # syne.config.json Zod loader, thresholds, custom layers & glob matcher
│   ├── mcp/
│   │   └── server.ts           # Built-in stdio MCP server (5 architecture tools)
│   ├── schema/
│   │   └── snapshot.ts         # Zod schemas, TS types, deterministic canonicalizer
│   ├── scanners/
│   │   ├── files.ts            # File discovery, safe reads, comment strippers, module paths
│   │   ├── infra.ts            # Compose, Dockerfile, package.json, .env.example (keys only)
│   │   ├── routes.ts           # Next.js App Router, Express, Fastify, Hono, NestJS, FastAPI routes
│   │   ├── schema.ts           # Prisma, SQL, Drizzle, Mongoose, SQLAlchemy model extraction
│   │   ├── tsconfig.ts         # JSONC parser, tsconfig/jsconfig extends & alias resolver
│   │   ├── workspace.ts        # Monorepo discovery (pnpm/npm/yarn) & cross-package resolver
│   │   └── imports.ts          # Lightweight TS/JS & Python import/alias extractor
│   ├── core/
│   │   ├── graph.ts            # Module aggregation, Tarjan SCC cycles, N-hop context
│   │   ├── drift.ts            # Snapshot-vs-live diffing engine
│   │   ├── impact.ts           # Reverse-BFS multi-hop blast radius analyzer
│   │   ├── init.ts             # 1-touch agent onboarding (config, skill/rules copy, MCP snippet)
│   │   └── rules.ts            # Architecture & custom forbidden-import rule evaluator
│   └── renderers/
│       ├── mermaid.ts          # Anti-clutter Mermaid diagram renderer
│       └── terminal.ts         # Picocolors CLI & markdown/JSON formatters
└── tests/
    └── snapshot.test.ts        # Schema validation, determinism, CLI wiring tests
```

---

## 7. v0.2 Additions: Monorepo Support & Custom Layer Rules

Starting in **v0.2**, `syne` extends its deterministic single-repo architecture map to support multi-package **monorepos** and declarative **custom layer boundaries** via `syne.config.json`, while preserving zero-config defaults and full backwards compatibility with `schemaVersion: "0.1"` snapshots.

### 7.1 Monorepo Discovery & Cross-Package Resolution
- **Workspace Discovery (`src/scanners/workspace.ts`):**
  - Automatically detects monorepos from `pnpm-workspace.yaml` (`packages` list) or root `package.json` `workspaces` (supporting both array syntax and `{ packages: [...] }`, including negated `!` exclusions).
  - Expands workspace glob patterns via `fast-glob` and builds a deterministic map of internal packages (`name`, POSIX `path`, root `entryFiles`, and `subpathExports`).
- **Cross-Package & Per-Workspace Alias Resolution (`src/scanners/tsconfig.ts`, `src/scanners/imports.ts`):**
  - Resolves cross-package imports referencing internal workspace names (e.g. `import { Card } from '@acme/ui'` or `@acme/ui/button`) directly to the target workspace file, emitting cross-package module edges in `moduleGraph.edges`.
  - Resolves `tsconfig.json` / `jsconfig.json` (`baseUrl`, `paths`, local `extends`) **per workspace**, falling back to the root `tsconfig.json` / `jsconfig.json` when a sub-package defines none — ensuring workspace-local `@/*` aliases resolve accurately without cross-contamination.
- **Snapshot Representation (`.syne/snapshot.json`):**
  - When a monorepo is detected, `.syne/snapshot.json` includes an optional top-level `workspaces` array:
    ```json
    "workspaces": [
      { "name": "@acme/db", "path": "packages/db" },
      { "name": "@acme/ui", "path": "packages/ui" },
      { "name": "@acme/web", "path": "apps/web" }
    ]
    ```
  - `workspaces` is deterministically sorted by `(name, path)` using ASCII code-point order and **omitted** on single-repo projects so single-repo snapshots remain byte-identical.

### 7.2 `syne.config.json` & Custom Layer Rules (`src/config/load.ts`, `src/core/rules.ts`)
- **Zero-Config Optional File:** When `syne.config.json` is absent at the repository root, all scanners and built-in rules operate identically to v0.1 defaults. When present, it is parsed via `parseJsonc` and validated with `SyneConfigSchema` (all top-level and nested properties optional):
  ```json
  {
    "ignore": ["**/generated/**"],
    "thresholds": {
      "maxFanIn": 8,
      "maxOut": 10,
      "snapshotBudgetKb": 15
    },
    "layers": {
      "ui": ["src/components/**", "packages/ui/**"],
      "db": ["src/db/**", "packages/db/**"]
    },
    "rules": {
      "forbiddenImports": [
        {
          "from": "ui",
          "to": "db",
          "severity": "error",
          "message": "UI layer must not import database layer directly"
        }
      ],
      "allowOrphans": []
    }
  }
  ```
- **Supported Fields:**
  - `ignore`: additional glob patterns merged into file discovery exclusions.
  - `thresholds`: overrides `maxFanIn` (`no-god-modules`), `maxOut` / `maxFanOut` (`max-fan-out`), and `snapshotBudgetKb` (`snapshot-size-budget`, converted to bytes via `Math.round(kb * 1024)`).
  - `layers`: maps custom or built-in architectural layer names to path globs/prefixes (e.g. `packages/ui/**` matches both the directory node `packages/ui` and nested files/modules `packages/ui/src/...`).
  - `rules.forbiddenImports`: array of `{ from, to, severity?: "error" | "warn", message? }` rules referencing custom `layers` keys, built-in `ArchitectureLayer` names, or direct path globs/prefixes.
  - `rules.allowOrphans` & `rules.severities`: optional orphan exemptions and severity overrides.
- **Reporting (`forbidden-imports`):**
  - Violations emit `ruleId: "forbidden-imports"` (default severity `"error"`) in both `syne check` and `syne scan` rule tables and deduct from the Architecture Health score just like `layer-boundaries`. Edges already covered by a custom `forbiddenImports` rule are not double-reported by default `layer-boundaries`.

### 7.3 Blast Radius Analysis (`syne impact <target>`)
- **Engine (`src/core/impact.ts`):**
  - Accepts a module ID/path, file path, workspace package name, API route path (`METHOD /path` or `/path`), or data model name.
  - Performs cycle-safe reverse BFS up to `--depth <n>` (default `3`), separating `directDependents` (`hop 1`) from `transitiveDependents` (`hop 2..n`) with dependency paths, `affectedRoutes`, `affectedEntryPoints`, `affectedModels`, and `riskLevel` (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`).
  - Supports `--json`, `--markdown` (<800 tokens for AI pre-refactor planning), and `--live`.

### 7.4 Expanded Stack Parsers (Lightweight Static Extractors)
- **Routes (`src/scanners/routes.ts`):** Adds **Hono** (including `basePath(...)`, chained routes, `.on(...)`, and same-file/cross-file `.route(...)` sub-app mounts) and **NestJS** (`@Controller(...)` + HTTP method decorators).
- **Schemas (`src/scanners/schema.ts`):** Adds **Drizzle ORM** (`pgTable`/`mysqlTable`/`sqliteTable` + `.references(...)`), **Mongoose** (`new Schema(...)` / `mongoose.model(...)` + `ref`), and **SQLAlchemy** (`__tablename__ = ...` + `Column`/`mapped_column` + `ForeignKey(...)`).

### 7.5 1-Touch Onboarding (`syne init`)
- **Engine (`src/core/init.ts`):**
  - Supports `--agent <antigravity|claude|cursor|codex|all>`, `--yes`, `--force`, and `--json`.
  - Suggests a starter `syne.config.json` from detected repo folders or monorepo workspaces, copies `SKILL.md` / `.mdc` rules without overwriting existing files unless `--force` is specified, and prints a ready-to-paste `mcpServers` JSON snippet.

### 7.6 Built-in MCP Server (`syne mcp`)
- **Stdio Transport (`src/mcp/server.ts`):**
  - Uses `@modelcontextprotocol/sdk` (`McpServer` + `StdioServerTransport`) with `console.*` redirected strictly to `stderr` so `stdout` carries pure JSON-RPC frames only.
  - Exposes 5 token-optimized tools: `syne_scan`, `syne_check`, `syne_diff`, `syne_context`, and `syne_impact`.

---

## 8. v0.3 Additions: Diagnostic Precision, Git Drift & MCP Resources

Starting in **v0.3.0**, `syne` preserves full `schemaVersion: "0.1"` snapshot schema compatibility while sharpening accuracy, I/O performance, and developer diagnostics:

1. **Single-Pass `ScanFileCache` & Safe `.gitignore` Support (`src/scanners/files.ts`):**
   - Each scan shares a per-run `ScanFileCache` memoizing UTF-8 file reads and JS/Python comment-stripped views across `infra`, `routes`, `schema`, and `imports`.
   - File discovery honors `.gitignore` alongside `.syneignore` while strictly ignoring `.env*` entries in `.gitignore` so `.env.example` / `.env.template` / `.env.sample` stay inspectable and real `.env*` secret files remain blocked.
   - `SYNE_VERSION` (`src/schema/snapshot.ts`) serves as the single version source for CLI, `ARCHITECTURE.md`, and MCP server metadata.
2. **Type-Only Import Accuracy & Line-Level Violation Clues (`src/scanners/imports.ts`, `src/core/graph.ts`, `src/core/rules.ts`):**
   - Inline type-only specifiers (`import { type Foo } from ...`, `export { type Foo } from ...` without value bindings) classify as `kind: "type"`, and `detectCycles` ignores `type` edges to eliminate false-positive cycle errors.
   - `RawImportEdge` captures 1-based `line` numbers; in-memory `edgeSamples` enrich `forbidden-imports`, `layer-boundaries`, and `no-circular-deps` issues with `locations` (`file:line -> specifier (targetFile)`) rendered as `↳ ...` clues without adding bloat to `.syne/snapshot.json`.
3. **Git-Ref Drift, Workspace Subgraphs & Context Fidelity (`src/core/drift.ts`, `src/renderers/mermaid.ts`, `src/cli.ts`, `src/mcp/server.ts`):**
   - `diffSnapshots` compares monorepo `workspaces` (`category: "workspace"`), and `syne diff --base <gitRef>` (MCP `syne_diff` `baseRef`) loads historical `.syne/snapshot.json` directly via `git show`.
   - `extractContext` resolves targets exact-first (workspace -> module/file -> route -> model -> service -> partial fallbacks); `syne context --live` rescans on demand; `syne scan --group-by workspace` groups Mermaid subgraphs by monorepo package; `syne init` runs an initial baseline scan by default (`--no-scan` to skip).
   - `syne mcp` caches recent live scans (`2500ms` TTL, invalidated by `syne_scan`) and exposes read-only resources `syne://snapshot` and `syne://architecture`.
