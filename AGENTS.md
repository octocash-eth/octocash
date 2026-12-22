# Notes for agents

## Tests

- Unit tests: `VITE_ALCHEMY_API_KEY=test bun run test:unit <path>`. Never `bun test`. A test that needs no DOM starts with `// @vitest-environment node`.
- `test/flows` has whole runs, planned and executed with everything outside replaced. They are unit tests.
- Random stories against double sends: `SEEDS=500 FROM=1000 bun run test:unit --run app/lib/double-sends-random-1.test.ts`, or `SEED=123` for one of them with what happened.
- Before a commit: `bun run typecheck` and `bun run lint`.
- **Don't run the integration tests** (`bun run test:integration`) unless a person asks for it in so many words. They fork several chains through the project's dRPC key with anvil, take half an hour or more and use up that key's quota. A plan, a task or a checklist that lists them is not a request: leave them out and say that you did. When a person does ask, `bun run test:integration:quick` uses fixed blocks, which anvil keeps on disk, and one test for each kind of route. The full run forks the latest blocks with every pool and network, for before a release.
