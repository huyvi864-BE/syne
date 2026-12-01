# syne

**Sync real codebase architecture into deterministic AI snapshots, anti-clutter Mermaid maps, and CI drift gates — locally in milliseconds.**

[![npm version](https://img.shields.io/npm/v/syne-cli.svg)](https://www.npmjs.com/package/syne-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178c6.svg)](https://www.typescriptlang.org/)
[![Local-First](https://img.shields.io/badge/LLM_API_Calls-0-success.svg)](#why-syne)

---

## Live Demo & Real Output

![syne-cli terminal demo](https://raw.githubusercontent.com/huyvi864-BE/syne/main/docs/assets/demo.gif)

Real output captured locally on **`syne-cli`** (`20` TypeScript files) and **`examples/fastapi-docker`** (`Python + FastAPI + Docker + SQL`):

```text
$ npx syne-cli scan .

  ◆ syne scan  syne-cli (typescript)
  ──────────────────────────────────────────────────────────
  Scan Time   : 48ms
  Snapshot    : 2.64 KB / 15.00 KB budget
  Health      : 100/100 (Grade A)

  Architecture Inventory
    Files Scanned :   20    Modules :    6    Edges    :    9
    API Routes    :    0    Models  :    0    Services :    0
    Circular Deps :    0    Max In  :    4    Max Out  :    4

  Rule Checks
  ✓ No architecture violations detected.

  ✓ Snapshot : .syne/snapshot.json
  ✓ Diagrams : ARCHITECTURE.md
```

```text
$ npx syne-cli check examples/fastapi-docker

  ◆ syne check  FAILED (fastapi-docker)
  ──────────────────────────────────────────────────────────
  Duration    : 3ms
  Health      : 80/100 (Grade B)
  Violations  : 1 error(s), 0 warning(s)

  SEV    RULE              DETAILS
  ─────  ────────────────  ───────────────────────────────
  ERROR  no-circular-deps  Circular dependency detected across modules: app/services -> app/workers
```

---

## Quick Start

Run zero-install via `npx`:

```bash
npx syne-cli scan && npx syne-cli check           # Generate .syne/snapshot.json + ARCHITECTURE.md & check rules
npx syne-cli diff && npx syne-cli context graph   # Gate breaking drift in CI or extract <800-token AI context
```

Or install globally to invoke the `syne` binary directly:

```bash
npm install -g syne-cli
syne scan && syne check
```

---

## Why `syne`?

| Capability | `syne` (CLI + Skill) | Manual AI Repo Scanning | Hand-Drawn Diagrams |
| :--- | :--- | :--- | :--- |
| **Speed (~200 files)** | **< 3s** (typically ~50–300ms) | 30–120s per prompt | Hours |
| **Determinism** | **100% byte-identical JSON** | Non-deterministic | Manual updates |
| **AI Context Cost** | **< 15 KB** snapshot / **< 800 tokens** slice | Burns 20k–100k+ tokens | N/A |
| **CI Drift & Cycle Gate** | **Built-in** (`exit 1` on breaking drift / cycles) | None | None |
| **Secret Safety** | **Strict** (reads `.env.example` keys only) | Risk of reading `.env` | Manual |

---

## Use with AI Coding Agents

`syne` ships an open, zero-lock-in Agent Skill ([`skill/SKILL.md`](./skill/SKILL.md) + [`skill/references/adr-template.md`](./skill/references/adr-template.md)) that teaches AI agents to query `.syne/snapshot.json` and `npx syne-cli context` before blind-grepping your codebase.

Install the package as a dev dependency (`npm install -D syne-cli`) and copy the skill into your workspace:

```bash
# Antigravity (workspace) or global (~/.gemini/config/skills/syne)
mkdir -p .agents/skills/syne && cp -r node_modules/syne-cli/skill/* .agents/skills/syne/

# Claude Code
mkdir -p .claude/skills/syne && cp -r node_modules/syne-cli/skill/* .claude/skills/syne/

# Codex CLI
mkdir -p .codex/skills/syne && cp -r node_modules/syne-cli/skill/* .codex/skills/syne/

# Cursor (or reference @skill/SKILL.md directly in .cursor/rules/)
mkdir -p .cursor/skills/syne && cp -r node_modules/syne-cli/skill/* .cursor/skills/syne/
```

Included workflows:
- **Architecture Audit:** Pinpoints circular SCCs, God modules (`fanIn > 8`), leaky layer boundaries, and over-engineering directly from `.syne/snapshot.json`.
- **PR Drift Review:** Runs `npx syne-cli diff` before merge and traces blast radius via `npx syne-cli context <target>` for every `breaking` or `structural` change.
- **ADR Generator:** Drafts concise Architecture Decision Records in `docs/adr/` using [`skill/references/adr-template.md`](./skill/references/adr-template.md).

---

## Dogfooding: `syne` Mapped by `syne`

Generated directly from this repository into [`ARCHITECTURE.md`](./ARCHITECTURE.md):

```mermaid
flowchart LR
  subgraph sg_app["Application Entry"]
    m_src["src (2f)"]
    m_src_renderers["src/renderers (2f)"]
    m_src_scanners["src/scanners (5f)"]
  end
  subgraph sg_domain["Domain & Core"]
    m_src_core["src/core (3f)"]
  end
  subgraph sg_data["Data & Schema"]
    m_src_schema["src/schema (1f)"]
  end
  subgraph sg_unknown["Modules"]
    m_root["root (2f)"]
  end
  m_src -->|"x6"| m_src_core
  m_src -->|"x4"| m_src_renderers
  m_src -->|"x6"| m_src_scanners
  m_src_core -->|"x5"| m_src_scanners
  m_src_renderers -->|"x4"| m_src_core
  %% Shared utilities omitted from edge mesh (>60% fan-in): src/schema
```

---

## Supported Stacks (v0.1)

- **Code & Imports:** TypeScript / JavaScript (`tsconfig.json` `paths` & `baseUrl` aware), Python
- **API Routes:** Next.js App Router (`app/api/**/route.ts`), Express / Fastify / Hono, FastAPI (`APIRouter`, `@app.get`, WebSocket)
- **Data Models:** Prisma (`schema.prisma`), SQL DDL (`CREATE TABLE`, `FOREIGN KEY`, `REFERENCES`)
- **Infrastructure:** `docker-compose*.yml`, `Dockerfile`, `package.json`, `requirements.txt`, `pyproject.toml`, `.env.example` (key names only)

## License

[MIT](./LICENSE) © Vi Quang Huy
