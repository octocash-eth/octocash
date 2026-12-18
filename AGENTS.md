# Notes for agents

## Tests

- Unit tests: `VITE_ALCHEMY_API_KEY=test bun run test:unit <path>`. Never `bun test`.
- Before a commit: `bun run typecheck` and `bun run lint`.
- **Don't run the integration tests** (`bun run test:integration`) unless a person asks for it in so many words. They fork several chains through the project's dRPC key with anvil, take half an hour or more and use up that key's quota. A plan, a task or a checklist that lists them is not a request: leave them out and say that you did.
