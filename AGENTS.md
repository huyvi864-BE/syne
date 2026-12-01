# AGENTS.md — syne

## Project Goal
`syne` is a fast, local-first CLI (TypeScript/Node.js) + Agent Skill (`SKILL.md`) that extracts real system architecture from a codebase into `.syne/snapshot.json` and Mermaid diagrams, detects architecture drift, and provides token-efficient context for AI agents.

## Engineering Rules
- **Stack:** TypeScript (ESM), Node.js >= 20, `tsup`, `commander`, `zod`, `fast-glob`, `yaml`, `picocolors`, `vitest`.
- **Deterministic First:** Every array in `.syne/snapshot.json` (nodes, edges, routes, models, issues) MUST be deterministically sorted so running `syne scan` twice yields byte-identical JSON.
- **Fast & Lightweight:** Target <3s execution on medium repos (~200 files). Avoid heavy compilers/AST suites unless strictly required.
- **Security:** Never read secret values from `.env` files — only parse key names from `.env.example`.
- **Naming:** Keep filenames short, lowercase, and non-redundant with their parent folder (e.g., `src/scanners/routes.ts`, not `src/scanners/RouteScannerService.ts`).
- **Scope Guard (v0.1):** No web UI, no LLM API calls inside the CLI, no telemetry.

## Verification Protocol
Before finishing any task, always run and verify:
1. `npm run build`
2. `npm test`
Report actual command results; never assume code compiles.
