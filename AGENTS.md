# Green Proof Repository Engineering Rules

1. **Single Source of Truth Contracts**: `contracts/*.schema.json`, `contracts/cli.json`, and `src/types.ts` are the canonical contracts. All modules must conform strictly to them without inventing implicit schemas.
2. **External Workspace Isolation**: Never store target app runs, screenshots, SQLite ledgers, credentials, or browser profiles inside this repository. All runtime state lives in a user-specified external `--workspace` directory.
3. **Anti-False-Pass Invariants**:
   - Sealed `Scenario` contracts are immutable once hashed (`scenario_sha256`).
   - `RepairProposal` may ONLY replace a single existing `control_id`'s locator binding in `ControlMap`. Any attempt to alter assertions, expected values, `must_use_ui`, timeouts, `force`, or `skip` must fail with `EXIT_CODES.POLICY_OR_TAMPER_BLOCKED` (`11`).
   - Fullstack `PASS` requires verified UI execution, same-flow correlation key from the same run attempt, passing mandatory backend probe, intact scenario seal, and required cleanup completion.
4. **Zero-Native-Addon Node 22 SQLite**: Use Node 22 built-in `node:sqlite` (`DatabaseSync`) with FTS5. Never add native C++ SQLite addons.
5. **Deterministic Verification**: Every module must compile under `npm run typecheck` and `npm run build` and pass `npm run test:unit` cleanly with zero skipped tests.
6. **Sanitization Hygiene**: Never commit real company names, private intranet IPs, personal home directory paths, or secret tokens. All examples and fixtures must be synthetic.
