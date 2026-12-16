# Repository instructions

- Limit every build and Vitest run to at most 10 GB of memory. Enforce the limit on the actual build or test processes, including containerized work; use a lower limit when practical. Do not run an unbounded build or Vitest process.

## Local verification: targeted only

- T3 Code's full typecheck (e.g. `apps/server` `tsc --noEmit`) and repo-wide test suites are memory-heavy and can be OOM-killed even under the 10 GB cap on this host. Do not run them locally, and do not run whole-repo checks "just to be safe" — they will exhaust memory or get terminated silently.
- Locally, only run checks scoped to what you changed: typecheck the affected package(s) (contracts, client-runtime, web, relay), and run the targeted tests for the touched areas (e.g. the speech tests under `apps/server`, `apps/web`, `packages/client-runtime`).
- Leave full-repo verification to CI (`build.yml` / `scripts/verify`). If a full local check is unavoidable, say so before running it and keep it inside the 10 GB cap.
