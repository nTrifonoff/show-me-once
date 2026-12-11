# Show Me Once — engineering instructions

Read docs/PRD.md, ARCHITECTURE.md, TECHNICAL_DECISIONS.md, RECORDING_SCHEMA.md, SECURITY.md, TEST_PLAN.md and IMPLEMENTATION_PLAN.md before changing code. Read docs/ASSIGNMENT.md when supplied; it takes precedence. Flag conflicts rather than silently resolving them.

## Working protocol

- Work on the requested milestone only. First inspect the repository, propose files, risks, acceptance tests and a short plan. Wait for approval before implementation.
- Keep changes small, readable and reviewable. Prefer pure functions, explicit state and composition; avoid speculative abstractions and dependencies.
- Strict TypeScript; validate external data at runtime; no unjustified any, non-null assertions, ignored errors or disabled checks. Use descriptive names and exhaustive action handling.
- Use pnpm, pin dependencies and commit the lockfile. Verify package compatibility with Node 22. Do not install global tools or modify machine settings without approval.
- Never use DOM click(), synthetic events or direct value assignment as replay substitutes. Use CDP browser input; verify behavior, never claim undetectability.
- Never guess a target or retry an already dispatched action. Stop with a typed reason when uncertain. Cancellation must prevent subsequent actions and release resources.
- Never persist raw screenshots, sensitive values or unfiltered page data. Do not log input values, tokens or secrets. Follow SECURITY.md.
- One execution engine for UI and MCP. No cloud backend, telemetry or external AI API.
- Run relevant tests, typecheck, lint and build; report exact commands and actual outcomes. Distinguish manual tests still needed from passed tests. Never fabricate results.
- Do not commit until requested; preserve full history. Do not push, publish or change visibility without approval. Never write the candidate's personal report.
- End each task with changed files, design decisions, test evidence, limitations, and next acceptance steps.

## Versioning and Release Management

- Follow Semantic Versioning (SemVer).
- Initialize application and shared package versions at `0.1.0`.
- Maintain synchronized application release versions across the monorepo.
- Keep the Chrome manifest version compatible with Chrome's numeric version requirements.
- Version recording schemas and bridge protocols independently from application releases.
- Follow Conventional Commits.
- Preserve the complete, unsquashed Git history.
- Maintain a concise changelog for meaningful releases.
- Do not automatically bump versions on every commit.
- Do not introduce Changesets, Semantic Release, Release Please, or equivalent release-management dependencies.
- Automate linting, formatting checks, type checking, tests, builds, and release artifact packaging through GitHub Actions.
- Version bumps, release tags, and published releases require explicit approval.
- Target `1.0.0` for the final submission after all acceptance criteria have been verified.
