# GitHub Copilot — repository agent instructions

Apply this instruction to Copilot Chat and coding-agent tasks in this repository. Preserve all project safety and engineering constraints.

## Mandatory session continuity

At the start of every Appointment session, read `docs/PROJECT_STATUS.md` and `AGENTS.md`.
Revalidate the recorded state against the current `main` HEAD, recent commits, relevant tests
and actual GitHub Actions results. Treat the project status file as the canonical cross-session
handoff, not as proof that old CI or implementation still passes. Update it with evidence,
remaining scope and the exact next action whenever work status changes.

Work directly on `main`; do not create branches or PRs unless the repository owner explicitly
authorizes an exception. Do not infer completion from a closed issue/PR or release tag.

For every task that creates, edits, reviews, audits, redesigns, or implements a user
interface, first read the complete skill:

`.agents/skills/ui-ux-design-master/SKILL.md`

Apply its methodology, responsive/mobile doctrine, accessibility requirements,
design-system constraints, platform conventions, RTL/i18n rules, and delivery
checklist. Do not merely summarize the skill or replace it with generic design
advice. If the file cannot be accessed, report that limitation rather than
pretending the skill was loaded.

## Data contract — mandatory

For every task involving domain data, IndexedDB, PostgreSQL/Supabase, repositories,
imports, synchronization or data-driven UI, read and follow `docs/DATA_CONTRACT.md`
in full. Trace and validate business rules, domain types, local schema/upgrades, remote
schema/migrations, generated database types, constraints, RLS, repositories, UI and tests
together. Update the contract status and add regression tests in the same change set.
Never claim alignment from TypeScript compilation alone. Do not invent hotels,
establishments, floors, rooms or workspaces. If remote schema history or a safe test
environment is unavailable, do not guess or apply speculative production DDL; report
the blocker.
