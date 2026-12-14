# Contributing to IM.codes

Thank you for contributing to IM.codes.

## Contributor License Terms

IM.codes is licensed under the **Business Source License 1.1 (BSL 1.1)** ([LICENSE](LICENSE)), converting to **Apache License, Version 2.0** on each version's Change Date.

By submitting a pull request, patch, issue comment containing code, or other contribution to this repository, you represent that you have the right to submit it and you grant **IM.codes** (and recipients of the software) a perpetual, worldwide, non-exclusive, royalty-free, irrevocable license to use, reproduce, modify, create derivative works from, sublicense, and distribute your contribution under:

1. The repository's **Business Source License 1.1 (BSL 1.1)** terms (including the **Apache License, Version 2.0** Change License upon the applicable Change Date); and
2. **IM.codes commercial licenses** issued by the Licensor (`support@im.codes`).

## Before Opening a PR

- Follow the repository architecture, shared-module, and i18n conventions in [AGENTS.md](AGENTS.md).
- Run `npm run lint -- --quiet`, `npm run typecheck`, and the relevant test suites for the areas you changed.
- When touching subprojects, also run typecheck and tests in each affected package (`server/`, `web/`, `apps/pc-app/`, and `cargo test --workspace` for `crates/imcodes-edge/`).
- Do not include API keys, tokens, credentials, or private machine identifiers in commits.
