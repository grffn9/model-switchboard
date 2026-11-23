# Model Switchboard

A local dashboard that sends each prompt to the best AI model you have access to. A small decision model reads the prompt, weighs each model's strengths, cost and remaining quota, and picks one. If that model fails or hits a limit, the prompt moves to the next best.

- **Routes across subscriptions and APIs:** GitHub Copilot, Gemini, two Claude accounts, the Claude, Gemini and DeepSeek APIs, and cheap open models through OpenRouter.
- **Tracks usage limits:** a local ledger counts requests, tokens and dollars per account, and low quota lowers a model's score. Real provider limit errors pause that account automatically.
- **Injects MCP prompts:** connects to your prompt library over MCP. Type `/prompt-name key=value` or use the Prompts button.
- **Handles more than text:** routes images, PDFs and audio to models that can read them, and image requests to an image model.
- **Protects private prompts:** text that looks like a key, password or ID stays on backends marked `trust: high`.

## Install

Requires Node.js 24 or later.

```bash
git clone https://github.com/grffn9/model-switchboard.git
cd model-switchboard
npm ci
cp .env.example .env
```

Add whichever keys you have to `.env`. A backend with a missing key or CLI shows as unavailable and is never routed to.

CLI backends use the login you already have for `copilot`, `agy` and `claude`.

### Claude API: key or `ant` sign-in

The Claude API backends accept either credential:

- **Sign in once** with the [`ant` CLI](https://github.com/anthropics/anthropic-cli): install it, then run `ant auth login`. The dashboard reads that sign-in through the Anthropic SDK, which refreshes it for you. To use a profile other than the active one, sign in with `ant auth login --profile <name>` and set `ANTHROPIC_PROFILE` in `.env`.
- **Or set `ANTHROPIC_API_KEY`** in `.env`.

A key that is set is used instead of the sign-in, as in the `ant` CLI and SDKs, so leave `ANTHROPIC_API_KEY` empty, and unset in your shell, to use the sign-in. When a sign-in expires, the Claude API account pauses for an hour and the error says to run `ant auth login` again.

### Two Claude accounts

Each subscription needs its own Claude config folder. Your default login is used for Max. To add Pro in PowerShell:

```powershell
$env:CLAUDE_CONFIG_DIR = "$HOME\.claude-pro"; claude auth login; Remove-Item Env:CLAUDE_CONFIG_DIR
```

On macOS or Linux:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-pro" claude auth login
```

Then set `CLAUDE_PRO_CONFIG_DIR` in `.env` to that folder.

## Use

```bash
npm start
```

Open <http://localhost:4319>. Example prompts:

```text
Write a Python function that reverses a string.
/code-review focus=security Check the login handler below.
/explain topic=recursion level=beginner
```

The right panel shows why a model was chosen, the runner-up scores, each account's usage and the MCP connection. **Priority** shifts routing toward quality, cost or speed. **Model** overrides the router. **Private** keeps a prompt on trusted backends. **Pause** takes an account out of routing for an hour.

## Configure

Everything personal is in [`config/switchboard.yaml`](config/switchboard.yaml):

- `accounts`: limits per window (`minute`, `hour`, `5h`, `day`, `week`, `month`) in requests, tokens or USD.
- `backends`: model, adapter, trust level, price and 0-10 skill scores per task.
- `router.decisionBackends`: which models make the routing decision, in order.
- `mcpServers`: any stdio MCP servers. The default expects `prompt-library-mcp` in the folder beside this repo.

To add a model from an OpenAI-compatible host, add a backend with `adapter: openai`, a `baseUrl` and an `apiKeyEnv`.

### What the limits can and cannot see

Vendors do not publish a live quota for subscriptions, so the limits in the config are estimates you can tune. The ledger only counts calls made through this app. Usage in other apps is invisible until the provider returns a limit error, and then the account is paused until its reset.

## How routing works

1. Detect private content and required input types.
2. Drop backends that are missing, paused, out of quota, untrusted for this prompt, or unable to do the task.
3. Score the rest on skill, remaining quota, cost, speed and your priority.
4. Ask the decision model to choose from that list. An invalid answer falls back to the top score.
5. Run the choice and fail over on limits, auth errors and outages.

A refusal is shown rather than retried on another provider, and a reply that fails midway is not spliced with another model's output.

## Security

The server binds to `127.0.0.1` and rejects other hosts and cross-site requests, because it can spend your quota. On a VPS, reach it through an SSH tunnel:

```bash
ssh -L 4319:localhost:4319 your-vps
```

CLI backends run with tools disabled in an empty folder, so a routed prompt can only produce text. API keys are removed from their environment, which also stops a subscription CLI from silently billing an API key. Prompt text is not stored in the usage database.

## Develop

```bash
npm test
npm run lint
npm run typecheck
npm run format
```
