# Contributing to Green Proof

## Requirements

- Node.js `>=22.13.0` (uses built-in `node:sqlite` with FTS5 — no native C++ addons required)
- Playwright Chromium (`npx playwright install chromium`)

## Local development checks

```bash
npm install
npm run typecheck
npm run build
npm run test:unit
npm run test:e2e
node --no-warnings dist/src/cli.js sanitize-check .
```

## Hygiene rules

- Never commit real company names, private intranet IPs, personal local paths, credentials, cookies, or browser profiles.
- All runtime state (workspaces, SQLite databases, screenshots, reports) must stay outside this repository.
- Run `green-proof sanitize-check .` and `npm test` before opening a PR.
