---
name: syne
description: >-
  Extracts deterministic codebase architecture, targeted N-hop module context,
  and architecture drift reports using the syne CLI and .syne/snapshot.json.
  Use when exploring an unfamiliar repo, modifying modules/routes/models,
  auditing coupling or layer boundaries, reviewing PR architecture drift,
  or generating Architecture Decision Records (ADRs).
---

# syne — Architecture Context & Drift Skill

Compatible with **Antigravity**, **Claude Code**, **Codex CLI**, and **Cursor**.

## Golden Rule: Context First, Never Blind-Scan

Before grepping or reading dozens of files across a codebase:
1. Check if `.syne/snapshot.json` exists. If missing or stale, run `npx syne-cli scan`.
2. Read `.syne/snapshot.json` (compact `<15 KB` map of `meta`, `infra`, `routes`, `dataModels`, `moduleGraph`, `metrics`) **or** run `npx syne-cli context <target>` to fetch an `<800`-token Markdown dependency slice for the exact module, file stem, route, model, or service you are editing.
3. Never read `.env` or `.env.*` secret files — `syne` exposes key names safely from `.env.example` only.

## Core CLI Commands

> If installed globally (`npm i -g syne-cli`), you can run `syne <command>` directly instead of `npx syne-cli <command>`.

| Command | Purpose |
| :--- | :--- |
| `npx syne-cli scan [path]` | Scan repo and write deterministic `.syne/snapshot.json` + `ARCHITECTURE.md`. |
| `npx syne-cli context <target> [path]` | Extract `<800`-token N-hop slice (upstream, downstream, routes, models, mini Mermaid). |
| `npx syne-cli diff [path]` | Compare live code against `.syne/snapshot.json` (`breaking` / `structural` / `minor`; exits `1` on breaking drift). |
| `npx syne-cli check [path]` | Check `no-circular-deps`, `no-god-modules`, `layer-boundaries`, `max-fan-out`, `no-orphan-modules`, and `snapshot-size-budget` (exits `1` on errors). |

---

## Workflow 1: Architecture Audit

Use when asked to review codebase health, coupling, or scalability bottlenecks.

1. Run `npx syne-cli scan` and `npx syne-cli check --json`, then inspect `.syne/snapshot.json`.
2. **Bottlenecks & Coupling:** Inspect `no-circular-deps` cycles, God modules (`fanIn > 8` / `no-god-modules`), and high fan-out hubs (`fanOut > 10` / `max-fan-out`).
3. **Leaky Layer Boundaries:** Flag runtime `layer-boundaries` violations (e.g., `ui -> data/infra`, `domain -> ui/api`, `data -> ui/api`).
4. **Over-Engineering:** Identify single-file pass-through wrappers, isolated `no-orphan-modules`, or unused `infra.services` / `infra.externalDeps`.
5. Present a prioritized findings table citing exact module IDs, metrics (`fanIn`, `fanOut`, `files`), and minimal concrete fixes.

## Workflow 2: PR Drift Review

Use before merging a PR or after implementing a cross-module feature.

1. Run `npx syne-cli diff` and `npx syne-cli check --live`.
2. Inspect every **`breaking`** item (removed routes, removed/altered model fields or relations, removed infra services, removed env keys) and **`structural`** item (new routes, new models, new dependencies, layer changes, or increased `circularDeps`).
3. Run `npx syne-cli context <id>` on each affected module or route to trace upstream callers and downstream blast radius without loading unrelated files.
4. Report ripple effects across API clients, DB migrations, deployment `.env.example` keys, and module boundaries.
5. Recommend either fixing unintended drift/cycles or running `npx syne-cli scan` to commit the updated `.syne/snapshot.json` and `ARCHITECTURE.md`.

## Workflow 3: ADR Generator

Use when `npx syne-cli diff` reveals deliberate `structural` or `breaking` changes (new database/cache/queue, external API integration, layer split, or contract change).

1. Read [references/adr-template.md](./references/adr-template.md).
2. Pull exact affected modules, routes, models, and infra services from `.syne/snapshot.json` and `npx syne-cli diff`.
3. Create `docs/adr/NNNN-<kebab-title>.md` following the template concisely — no filler prose.
4. Verify with `npx syne-cli scan` and `npx syne-cli check`.
