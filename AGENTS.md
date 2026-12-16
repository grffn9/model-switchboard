# AGENTS.md

Instructions for every AI coding agent in this repo: Claude Code, GitHub Copilot and Gemini/Antigravity. The tool-specific files (`CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`) only point here, so this is the one file to keep current.

## Project

A local dashboard that routes each prompt to the best available AI model, using a decision model, tracked usage limits and an MCP prompt library. TypeScript on Node 24+ with no build step, plus a vanilla HTML/JS front end.

## Commands

- Install: `npm ci`
- Run locally: `npm start`
- Test: `npm test`
- Lint / typecheck: `npm run lint` and `npm run typecheck`
- CI: [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs install, test, lint and typecheck on Windows, macOS and Linux for every PR. Its checks must be green before a merge.

## Workflow

- Never commit directly to `main`. Work on a branch named `<engine>/<issue>-<slug>`, e.g. `claude/12-add-login` or `copilot/7-fix-export`. Autopilot builds use `switchboard/<issue>-<slug>`, since routing picks the engine after the branch exists and can switch it partway.
- Work in a git worktree, never the main checkout, so parallel agents don't collide (`git worktree add ../model-switchboard-<slug> -b <branch>`; Claude Code uses `.claude/worktrees/`). For Claude Code, `.claude/hooks/require-worktree.ts` blocks file edits and `git commit` in the main checkout.
- One issue per branch and PR. Put `Closes #<issue>` in the PR body.
- Stay inside the issue's scope. Mention unrelated problems in the PR description instead of fixing them.
- Commit in small, logical steps with imperative messages ("Add login form", not "added stuff").

## Definition of done

- Install, test, lint and typecheck commands above all pass.
- New behavior has a test, or the PR says exactly how it was verified.
- Every acceptance criterion in the issue is checked off or explained.
- The PR template, [`.github/pull_request_template.md`](.github/pull_request_template.md), is filled in, including anything left undone. Fill in every section; write "None" rather than deleting one.

## Rules

- Never commit secrets. Config goes in `.env` (gitignored); add every new variable to `.env.example` with a placeholder.
- Don't change `.github/workflows/` unless the issue asks for it.
- Don't add a dependency without a one-line reason in the PR.
- Code must work on Windows, macOS and Linux: use path helpers, not hard-coded separators or shell-specific scripts.
- TypeScript must stay erasable (no enums or parameter properties), because Node runs `src/` directly.
- Keep the server loopback-only, and API keys out of CLI and MCP child environments.
- Keep CLI backends tool-free in the empty sandbox folder. The one exception is agent mode: a session where the user picked a folder, where only CLI backends run, inside that folder, with tools on.
- Never store prompt text in the usage database.
- Match the UI to [`DESIGN.md`](DESIGN.md): use its tokens in `public/styles.css` and its rules for new screens.

## Learned conventions

<!-- When an agent gets something wrong in this repo, add a one-line rule here so no agent repeats it. -->

- Never show a guessed limit or usage figure as data, in the UI or the shipped config: show the provider's real numbers, a cap the user set (labelled as theirs), or say there are no numbers and why.
