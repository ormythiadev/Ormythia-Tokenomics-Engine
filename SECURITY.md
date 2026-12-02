# Security policy

**Report vulnerabilities privately** to **OrmythiaDev@gmail.com** (also listed in `security.json`, published on-chain with each program). Please don't open public issues for security bugs.

- Scope: the `buyback_splitter` (`3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT`) and `token_locks` (`3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE`) programs, and the keeper scripts in `keeper/`.
- Out of scope: Pump, PumpSwap, Squads and Pyth programs (report to their teams); front-end phishing; issues requiring a compromised admin multisig.
- Please include: the affected instruction, a proof of concept (a LiteSVM test or fork script is ideal), and the impact.
- We aim to acknowledge reports within 72 hours. `buyback_splitter` is immutable once finalized, so its mitigations may be operational (bot key rotation, reward-root veto) rather than code change; `token_locks` can be patched through the multisig (48h time lock).
- Rewards: <describe your bug bounty, e.g. Immunefi link, or "case by case">.
