# ADR-NNNN: <Short Decision Title>

- **Status:** Proposed | Accepted | Superseded
- **Date:** YYYY-MM-DD
- **Deciders:** <owner / team>

## Context & Problem
<2–4 sentences describing the technical constraint, scaling bottleneck, or product requirement motivating this architectural change.>

## Decision
<Concrete architectural decision made, naming the affected modules, contracts, or infrastructure components.>

## System Impact (from `syne diff`)
- **Modules & Layering:** <added, removed, or re-wired modules and dependency edges>
- **API Contracts:** <added, modified, or breaking/removed routes>
- **Data & Infrastructure:** <schema models, DB/cache/queue services, and `.env.example` keys>

## Consequences & Trade-offs
- **Positive:** <benefits gained (decoupling, latency, maintainability, reliability)>
- **Risks & Mitigations:** <breaking impacts, migration steps, rollback path, or follow-up work>

## Verification
- [ ] Run `npx syne scan` to update `.syne/snapshot.json` and `ARCHITECTURE.md`
- [ ] Run `npx syne check` and confirm `0` error-level violations
