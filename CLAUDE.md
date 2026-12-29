# Notes for Claude sessions working in this repo

## Git identity
- Commit as **OrmythiaDev <OrmythiaDev@gmail.com>**, author and committer, every time:
  `git -c user.name=OrmythiaDev -c user.email=OrmythiaDev@gmail.com commit …`
  (or set it once with `git config user.name OrmythiaDev && git config user.email OrmythiaDev@gmail.com`).
- Credit Claude only with a `Co-Authored-By: Claude … <noreply@anthropic.com>` trailer at the end of the message.
- Don't put session links (claude.ai/code/session…) or other private URLs in commit messages.
- Branch `main` is public and the bot servers install from it by commit hash: ask before pushing.

## Safety
- Never commit secrets: keypairs, `.env` files, API keys, RPC URLs with keys, webhook URLs. `git config core.hooksPath .githooks` enables the pre-commit check.
- Mainnet actions (deploys, multisig proposals, spending) need the owner's explicit go-ahead.
