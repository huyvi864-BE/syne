---
name: syne
description: >-
  Extracts deterministic codebase architecture, multi-hop blast radius,
  targeted module context, and architecture drift reports using Syne's MCP
  server or CLI. Use before refactoring modules/routes/models, when exploring an
  unfamiliar repo or monorepo, auditing coupling or custom layer boundaries,
  reviewing PR architecture drift, or generating Architecture Decision Records.
---

# syne — Architecture Context, Blast Radius & Drift Skill

Compatible with **Antigravity**, **Claude Code**, **Codex CLI**, and **Cursor**.

## Golden Rule: MCP First, CLI Fallback, Never Blind-Scan

Before grepping or reading dozens of files across a codebase:
1. **Prefer Syne MCP tools & resources** when the `syne` MCP server is connected in your environment (`syne_impact`, `syne_context`, `syne_check`, `syne_diff`, `syne_scan`, plus read-only resources `syne://snapshot` and `syne://architecture`). They return compact token-optimized payloads directly.
2. **Fall back to CLI (`npx syne-cli ...`)** or read `.syne/snapshot.json` directly when MCP is unavailable. Run `npx syne-cli scan` first if `.syne/snapshot.json` is missing or stale.
3. **Never touch real secrets:** never read `.env` or `.env.*` files — `syne` safely extracts key names from `.env.example` only.

## MCP Tools & CLI Quick Reference

> If installed globally (`npm i -g syne-cli`), you can run `syne <cmd>` directly instead of `npx syne-cli <cmd>`.

| Goal | MCP Tool (Preferred) | CLI Fallback |
| :--- | :--- | :--- |
| **Pre-refactor blast radius** | `syne_impact` (`target`, `depth`, `format: "markdown"`) | `npx syne-cli impact <target> --markdown` |
| **Focused module/route/workspace context** | `syne_context` (`target`, `depth`, `maxTokens: 800`, `live`) | `npx syne-cli context <target> --live` |
| **Rule & boundary validation** | `syne_check` (`live: true`) | `npx syne-cli check --live` |
| **PR / git-ref drift inspection** | `syne_diff` (`baseRef?: "main"`) | `npx syne-cli diff --base main` |
| **Refresh snapshot & Mermaid** | `syne_scan` | `npx syne-cli scan --group-by workspace` |
| **Read baseline architecture** | MCP Resource `syne://snapshot` / `syne://architecture` | `.syne/snapshot.json` / `ARCHITECTURE.md` |

---

## Workflow 1: Pre-Refactor Blast Radius Check

Use **before** editing shared utilities, database tables/models, monorepo packages, or API handlers.

1. Call **`syne_impact`** (or `npx syne-cli impact <target> --markdown`) passing the module ID, workspace name (e.g. `@acme/db`), route path, or model name.
2. Inspect `riskLevel` (`LOW` / `MEDIUM` / `HIGH` / `CRITICAL`), `directDependents` (hop 1), `transitiveDependents` (hop 2..n), `affectedRoutes`, and `affectedEntryPoints`.
3. Call **`syne_context`** on any high-fan-in dependent before modifying shared contracts or types.

## Workflow 2: Architecture Audit

Use when asked to review codebase health, coupling, monorepo boundaries, or scalability bottlenecks.

1. Call **`syne_scan`** and **`syne_check`** (or `npx syne-cli scan && npx syne-cli check --json`), then inspect `.syne/snapshot.json` (including `workspaces` for monorepos and any `syne.config.json` `layers` / `forbiddenImports`).
2. **Bottlenecks & Coupling:** Inspect `no-circular-deps` cycles, God modules (`fanIn > 8`), and high fan-out hubs (`fanOut > 10`).
3. **Leaky Layer Boundaries:** Flag built-in `layer-boundaries` violations (e.g. `ui -> data/infra`, `domain -> ui/api`) and custom `forbidden-imports` rules defined in `syne.config.json`, inspecting reported `locations` (`↳ fromFile:line -> specifier`) for pinpoint edits.
4. **Over-Engineering:** Identify single-file pass-through wrappers, orphaned modules (`no-orphan-modules`), or unused `infra.services` / `infra.externalDeps`.
5. Present a prioritized findings table citing exact module IDs, metrics (`fanIn`, `fanOut`, `files`), and minimal concrete fixes.

## Workflow 3: PR Drift Review

Use before merging a PR or after implementing a cross-module feature.

1. Call **`syne_diff`** and **`syne_check`** with `live: true` (or `npx syne-cli diff && npx syne-cli check --live`).
2. Inspect every **`breaking`** item (removed routes, removed/altered model fields or relations, removed infra services, removed env keys) and **`structural`** item (new routes, new models, new dependencies, layer changes, workspace changes, or increased `circularDeps`).
3. Run **`syne_impact`** on each modified module or model to confirm all affected routes and callers were tested.
4. Recommend either fixing unintended drift/boundary violations or running **`syne_scan`** (`npx syne-cli scan`) to commit updated `.syne/snapshot.json` and `ARCHITECTURE.md`.

## Workflow 4: ADR Generator

Use when **`syne_diff`** reveals deliberate `structural` or `breaking` changes (new database/cache/queue, new monorepo package, layer split, or contract change).

1. Read [references/adr-template.md](./references/adr-template.md).
2. Pull exact affected modules, routes, models, blast radius, and infra services from `.syne/snapshot.json` and `syne_diff`.
3. Create `docs/adr/NNNN-<kebab-title>.md` concisely using the template — no filler prose.
4. Verify with `syne_scan` and `syne_check`.
