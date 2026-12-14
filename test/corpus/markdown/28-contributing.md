# Contributing to Fernwood

Welcome! We're thrilled you're interested in contributing to **Fernwood**—a lightweight, privacy-first logging framework for modern web applications. Every contribution, big or small, helps us build a more robust, inclusive, and sustainable open-source ecosystem.

## Getting Started

Follow these steps to set up your local development environment:

1. **Fork the repository**  
   Click the *Fork* button on GitHub, then clone your fork locally:
   ```bash
   git clone https://github.com/your-username/fernwood.git
   cd fernwood
   ```

2. **Install dependencies**  
   Fernwood uses Node.js 18+ and pnpm. Run:
   ```bash
   pnpm install
   ```

3. **Run tests**  
   Ensure everything works before making changes:
   ```bash
   pnpm test
   ```

4. **Start the dev server**  
   For local testing and examples:
   ```bash
   pnpm dev
   ```

## Commit Messages

We follow the [Conventional Commits](https://www.conventionalcommits.org/) spec. Format:  
`<type>(<scope>): <description>`

Example:
```text
feat(logger): add support for structured JSON output

- Introduces `Logger#logJSON()` method
- Includes unit tests and docs
- Fixes #142
```

## Issue Labels

| Label | Meaning |
|-------|---------|
| `good first issue` | Great for newcomers—well-scoped and low-risk |
| `bug` | Confirmed reproducible issue |
| `enhancement` | New feature or improvement |
| `documentation` | Updates to docs, README, or comments |
| `help wanted` | We’d love community help with this |

> [!TIP]  
> Before opening a PR, search existing issues and pull requests to avoid duplicates.

> [!IMPORTANT]  
> All contributions must include tests. No PR will be merged without passing CI checks.

## Code Review Checklist

- [ ] Code follows project style and conventions (run `pnpm lint`)
- [ ] Tests pass and cover new/changed behavior
- [ ] Documentation is updated (JSDoc, README, examples)
- [ ] Commit messages follow the Conventional Commits format
- [ ] No breaking changes introduced without migration notes

<!-- This project is tested across Chrome, Firefox, Safari, and Edge latest stable versions. -->

## Code of Conduct

We expect all contributors to adhere to our [Code of Conduct](CODE_OF_CONDUCT.md). Be kind, respectful, and constructive—everyone is welcome here.

Thank you for helping make Fernwood better, one commit at a time 🌿