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
