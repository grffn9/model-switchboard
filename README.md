# Model Switchboard

A local dashboard that sends each prompt to the best AI model you have access to. A small decision model reads the prompt, weighs each model's strengths, cost and remaining quota, and picks one. If that model fails or hits a limit, the prompt moves to the next best.

- **Routes across subscriptions and APIs:** GitHub Copilot, ChatGPT Pro (through Codex), Gemini, two Claude accounts, the Claude, OpenAI, Gemini, xAI, Mistral, Groq and DeepSeek APIs, and cheap open models through OpenRouter. Every model each subscription offers is configured, at every effort level it accepts.
- **Sets itself up:** the first time it opens, it walks you through linking each account, your custom instructions and your MCP servers. Keys are saved to `.env` for you and work without a restart.
- **Tracks usage limits:** reads real usage from GitHub Copilot (AI credits this month), Codex (percent of its plan's windows, and your credit balance) and Claude subscriptions (percent of the 5-hour and weekly limits), and checks API spend against the budgets you set. Nothing is estimated: an account without real numbers says so. Low quota lowers a model's score, an exhausted account is skipped, and real provider limit errors pause that account automatically.
- **Works in your folders:** pick a folder, such as one of your repos, when you start a session, and Claude Code, Copilot CLI, Codex or Antigravity works in it with its tools on, so it can implement a feature end to end. Sessions are grouped by folder in the sidebar and keep running if you close the tab.
- **Builds issues toward a goal you agree:** label a GitHub issue `autopilot: ready` and autopilot drafts a goal into it for you to refine. Label it ready again and autopilot builds it in a new worktree, runs your checks, and keeps going until a model from another maker confirms the goal is met. Then it opens a pull request. It merges only in repos you mark for it, never in this one.
- **Builds whole apps from a charter:** write what the app is, what it must not do and what done means, and the Apps panel makes a repo, has an agent set it up with acceptance tests from your charter, then plans and builds it goal by goal through autopilot until the tests pass and a model judges the charter met. It asks you only what the charter can't settle.
- **Injects MCP prompts:** connects to your prompt library over MCP. Type `/prompt-name key=value`, start with "Load the prompt name prompt", or use the Prompts button.
- **Handles more than text:** routes images, PDFs and audio to models that can read them, and image requests to an image model.
- **Routes on measured benchmarks:** with a free [Artificial Analysis](https://artificialanalysis.ai) key, the decision model reads each model's Intelligence Index, and the score uses its measured output speed in place of the config's estimate.
- **Protects private prompts:** text that looks like a key, password or ID stays on backends marked `trust: high`.

## Install

Requires Node.js 24 or later, and git access to the private [`grffn9/model-backends`](https://github.com/grffn9/model-backends) repository, which `npm ci` installs over SSH.

npm 12 blocks Git dependencies by default (`EALLOWGIT`). The project's `.npmrc` sets `allow-git=root` to permit Git dependencies declared in `package.json`, while still blocking transitive Git dependencies. No global npm configuration change is needed.

```bash
git clone https://github.com/grffn9/model-switchboard.git
cd model-switchboard
npm ci
npm start
```

The first time it opens, the dashboard shows setup:

1. **Link your accounts.** Every provider in the config is listed, grouped into subscriptions, API keys and free tiers, with whether it is linked and how many of its models are ready. Paste a key and press Save: it is written to `.env` (created from `.env.example` if you have none) and works straight away. Subscriptions sign in through their own CLI, so each one shows whether its CLI is installed and the commands to install it and sign in; Check again picks up a sign-in made since. The key itself never goes back to the page, only whether one is set and where.
2. **Instructions and MCP servers.** Custom instructions are sent to every model you route a prompt to, as its system prompt (or at the top of the prompt for CLIs), but never to the decision models. Add an MCP server by its folder, its script, or a command such as `npx` with arguments: a folder runs the script its `package.json` names (or `server.js`, `index.js` and the like), `.js` and `.ts` files run with Node and `.py` files with Python. It connects straight away and its prompts appear under Prompts.
3. **Finish** opens the dashboard with every linked model in the Model menu.

**Setup** in the top bar opens the same screens whenever you want to add a key, an account or an MCP server. You can still edit `.env` by hand instead; a backend with a missing key or CLI shows as unavailable and is never routed to.

Gemini models with no free tier, image generation included, use their own `GEMINI_PAID_API_KEY` from a Google Cloud project with billing on, so a free-tier key never hits a paid-only model.

CLI backends use the login you already have for `copilot`, `agy`, `claude` and `codex`.

### ChatGPT Pro through Codex, and Codex credits

ChatGPT has no API for a subscription, so your ChatGPT plan is used through the Codex CLI signed in with your ChatGPT account. Its account is labelled **ChatGPT Pro (Codex)**; on another plan, change `accounts.codex.label` in the config to match.

Install the [Codex CLI](https://github.com/openai/codex) (`npm install -g @openai/codex`), run `codex login` and choose **Sign in with ChatGPT**. Codex credits belong to your ChatGPT account, so an API key never spends them; the dashboard keeps `CODEX_API_KEY` and `OPENAI_API_KEY` out of the CLI's environment for that reason.

The Codex card shows percent used of each plan window and your credit balance. Routing follows the plan windows only: once any window is used up, Codex is skipped until it resets, and a window running low counts as low however many credits are left. The dashboard never routes prompts just to spend credits; the Codex CLI can still spend them when you run it yourself.

Some Codex models also have a limit of their own, which the card lists under the model's name. When one is used up, only that model is skipped and Codex's other models stay routable; a "usage limit for {model}" error from the CLI likewise pauses only that model, not the whole account.

Every model Codex lists for a ChatGPT Pro sign-in and runs is configured, from low to max effort. Codex also lists GPT-5.5 but rejects it for a ChatGPT sign-in, so it is left out. On a plan without some of these models, one the plan lacks is skipped for 6 hours the first time it fails, and the prompt moves on to the next best. Codex's `ultra` effort, which hands work to subagents, is left out, and runs use the standard speed tier, since Fast spends credits twice as fast.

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

The dashboard opens at <http://localhost:4319> in your default browser. To stop that, set `SWITCHBOARD_OPEN_BROWSER=false` in `.env`. `npm run dev` restarts on every change, so it never opens a browser, and neither does Linux with no display, such as a VPS. Example prompts:

```text
Write a Python function that reverses a string.
/code-review focus=security Check the login handler below.
/explain topic=recursion level=beginner
Load the implement feature prompt. Add a dark mode toggle to settings.
```

A library prompt named at the very start of a message is put in front of the rest of it, which becomes your request. Name it as a slash command or in words, with load, use, run or apply ("Use my code review prompt on this diff"). Case, hyphens and underscores in the name don't matter, nor do spaces when you use words. In words the name's order and word forms don't matter either, so "Load the feature implementation prompt" loads `implement-feature`, as long as only one prompt fits; a message that names no prompt in the library goes to the model as you typed it.

The left sidebar lists your sessions under the folder each one works in, newest first. Click a folder's name to fold it away, or the **+** beside it to start a new session in that folder. Type in the filter box above the list to narrow it to sessions whose title or folder name holds every word you type. Right-click a session, or press the menu key or Shift+F10 on it, for its menu: **Rename** edits its title in place (or press F2 on it; Enter saves, Escape cancels), **Archive** moves it out of the main list, and **Delete** removes it and its saved transcript. Stop a running session before you archive or delete it. To delete several at once, click **Select** at the top of the sidebar, tick the sessions you want (or **All** to tick every one on screen; running sessions and those in folded folders are left out), then **Delete**; **Cancel** or Escape leaves without deleting. **Archived** at the bottom of the sidebar, shown once a session is archived, lists archived sessions, which you can open, filter and **Restore** from the same menu; sending a prompt in an archived session also restores it. Each session's dot shows whether it is running (pulsing), finished since you last looked (orange), failed (red square) or idle (grey ring). **New session** starts another; sessions run on the server, so several can run at once and a run keeps going if you close or reload the tab.

**Folder** under the prompt picks where a new session works: one of your folders, one a session used before, or any other folder, which **Browse…** lets you pick in your system's folder picker (File Explorer on Windows, Finder on macOS, zenity or kdialog on Linux) or you can type as a full path. The picker opens on the machine running the dashboard, so it is hidden where there is no screen, such as on a server reached over SSH. Leave it on **No folder** for a chat where models only write text. In a folder the session is in agent mode: only the CLI backends (Claude Code, Copilot CLI, Codex and Antigravity) take it, and they run inside that folder with tools on and approvals skipped, since no one is there to approve them, so they can read and edit files, run commands and use git. A session's folder is fixed once it starts.

**Attach** adds files to the next prompt, and pasting a screenshot into the message (Ctrl+V, or Cmd+V on macOS) attaches it the same way. Pasting text never attaches anything, even when the clipboard also holds a picture of it, as Office copies do. Dropping files on the composer attaches them too (a dropped folder is left out); a file dropped anywhere else attaches nothing and leaves the dashboard open, with a note to drop it on the message box. An image attachment shows a thumbnail beside its name, so pasted screenshots can be told apart before sending. Attachments go to the API backends only, so they are off in a folder.

While an agent works, its reply lists each step as it happens, such as "Read src/login.ts", "Edited src/login.ts" or "Ran `npm test`", along with what the agent says between steps. The steps are kept with the reply, folded away once it finishes, and a page that opens the session mid-run sees every step so far. Every run, chat or agent, shows how long the model has been working under the prompt. Each CLI's JSON output is read for this: `claude --output-format stream-json`, `copilot --output-format json`, `codex exec --json` and `agy --output-format stream-json`.

The right panel shows why a model was chosen, the runner-up scores, each account's usage and the MCP connection. **Priority** shifts routing toward quality, cost or speed. **Model** overrides the router, grouped by account; if the model you pick hits its limit, the prompt moves on to the router's next best. **Effort** sets how hard the model thinks; Auto matches it to the prompt, and picking a model narrows the list to the levels that model accepts. **Private** keeps a prompt on trusted backends. **Pause** takes an account out of routing for an hour.

If you disagree with the router's pick once you see it, **Disagree? Rerun on** under the routing decision runs the same prompt and history again on the model and effort you choose. It starts on the router's own pick, so you can keep the model and only raise the effort, and offers only the models that could take that prompt. A rerun skips the decision model and never falls back to another model. The earlier answer stays until the rerun finishes, then folds away as **Replaced**, where you can still open it to compare, and is no longer sent to models. If the rerun fails, the earlier answer stands. A prompt sent as Private stays private when rerun. A prompt with attachments can't be rerun, since their contents aren't kept; send it again with them instead.

### Autopilot

Autopilot builds GitHub issues into pull requests. You don't review its work as it goes. You agree the goal it works toward, and it keeps working until that goal is met, like Claude Code's `/goal`. Turn it on under `autopilot` in [`config/switchboard.yaml`](config/switchboard.yaml), list the repos it watches with each one's check commands, and sign in to the [GitHub CLI](https://cli.github.com) with `gh auth login`. Then label an issue `autopilot: ready`. Every few minutes, autopilot:

1. **Picks up** open issues labelled ready, lowest number first, if the label was added by someone in `labelers` (by default only the account `gh` is signed in as, since the issue becomes the prompt for an agent with approvals skipped). An issue labelled by anyone else gets a comment saying why and loses the label.
2. **Drafts the goal** when the issue has no `## Goal` section. A model with no tools turns the issue into a goal: one sentence on the end state, then "Done when" points a reviewer can confirm from the diff and the check results, what's out of scope, and any open questions. Autopilot adds the draft to the end of the issue under `## Goal` and moves the issue to `autopilot: refine-goal` with a comment. This is where you come in. Edit the goal in the issue until it says what done means, settle or delete the open questions, and label the issue ready again. A draft doesn't count toward `maxPerDay`. To skip drafting, write the `## Goal` section yourself before you label the issue. If you add one while autopilot drafts, yours wins and the draft is dropped. If the dashboard stops mid-draft, the issue still goes to `refine-goal`, since the draft may already be in it.
3. **Builds** it in a new git worktree under `data/worktrees`, on a branch `switchboard/<issue>-<slug>` made from the default branch, as an ordinary agent session you can open, follow and stop. The session is listed in the sidebar under its repo and titled with the issue. Only autopilot can send to it while the build runs, and no other session or direct run can start in its folder, so nothing else changes the worktree. It becomes read-only once the build is over. The agent is told to commit but never to push or open a PR.
4. **Checks** it with the repo's `checks`, in order, in the worktree, after committing anything the agent left uncommitted. They run code the agent wrote, so they get no API keys or GitHub tokens. A check that runs past 30 minutes, or that is stopped, is ended along with everything it started, including anything still running after its shell exits. Checks that change or add files, or that leave another commit or branch checked out, count as failing, so the commit that gets reviewed and pushed is exactly the one that was checked.
5. **Checks the goal**: once the checks pass, a model from a different maker than every model that built it (Copilot running a Claude model counts as Claude) judges the diff against each point of the goal, with no tools. Its verdict is met, not met, or impossible as written. Unlike `/goal`'s evaluator, which reads only the conversation, it sees the real diff and knows the checks passed. A real bug, or a test weakened to get the checks to pass, also counts as not met. Each model gets `askMinutes` (3 by default) to answer, the same as for drafts and for the app orchestrator's plans and judgements. One that takes longer is stopped and the next is asked, up to three: one from another maker if there is one, and at medium effort rather than the high effort a question starts at. A model that can't take the question at all, such as one your plan doesn't include, is skipped without using up one of the three.
6. **Fixes** it: a failed check, files the checks changed, a change to a `locked` path, or the goal points found unmet go back to the agent's session, up to `fixRounds` times. Locked paths, such as a folder of acceptance tests, are checked before the checks run, and the agent is told which they are. An agent that finds a locked test itself wrong says so with a `LOCKED TEST:` line instead of changing it, and so does a goal question that names a locked path.
7. **Opens the PR** once the goal is met, with `gh`, pushing the commit that was checked and judged and nothing added after: `Closes #<issue>`, the agent's description, the goal, the check results, the verdict, and any existing test the build changed or deleted. The PR is ready to review and the issue gets `autopilot: pr-open`. In a repo set to `autoMerge`, autopilot first asks GitHub Copilot to review the PR, unless your Copilot credits are used up and extra spending is off (read from the same account `gh` is signed in as), Copilot is already asked, such as by a repo that asks on every PR, or GitHub refuses the request. It waits up to 15 minutes for the review, out of turn so other PRs in the repo can still merge. Copilot's comments on the code go to the agent's session, which fixes the ones it agrees with and says in the PR description which it didn't act on and why. That fix is checked, judged and pushed like the first commit. Copilot is asked once a build, so the fix isn't reviewed again. A review with no comments, or none in 15 minutes, goes straight on to the merge, and a repo that got no review in time isn't asked again for six hours. A PR you merge or close yourself while it waits ends the build there. The build's note says what came of it. Autopilot then merges the PR (squash), the issue closes, and the build shows as **Merged**. Only work that was checked together with everything already on the base branch merges. If something else merged while it built, such as another goal built at the same time, autopilot takes that in and runs the checks again before merging, up to five times. The goal is judged again only if that changed the PR's own diff, and an agent is called in only to resolve conflicts. If the merge fails, or GitHub doesn't show the PR merged straight after (such as when the repo uses a merge queue), the PR stays open and the issue goes to `autopilot: needs-you`. `autoMerge` can never be on for Model Switchboard's own repo, since a merge there could change the rules autopilot runs by. That includes other clones of it: if autopilot can't read which GitHub repo its own checkout is, it leaves the PR open with a note saying so, and the next build reads it again.
8. **Hands the goal back** when the build can't get there: the goal was judged impossible as written, the agent replied that it needs a decision only you can make, or the checks or the goal still fail when the rounds run out. The issue goes back to `autopilot: refine-goal` with a comment saying why, and there is no PR. Narrow the goal, settle what's unclear or split the issue, or leave the goal as it is to give the build another try. Then label it ready again. The next build carries on from the same branch, or from a new branch made from it if that one is checked out somewhere, such as where you looked at it. Its agent is told why the last one stopped, with the reviewer's findings or the end of the failing check's output. No maker whose model worked on the branch in any earlier build may judge it, and the PR names every model that worked on it. If an old build didn't record which models those were, no model judges it and it comes to you as a draft PR.

Something other than the goal can go wrong. A build that is stopped, a failed agent run, or no model from another maker to check the goal gives `autopilot: needs-you` with a comment saying why. If the build has commits and wasn't stopped, you also get a draft PR. With no commits there is no PR. Label the issue ready again: a build that left no PR is carried on from its branch. One that opened a draft only because no model gave a verdict isn't built again: its branch takes in the main branch, the checks run, and the goal is judged, with an agent called in only if it's found unmet. The same PR is then updated and marked ready. Any other draft, or one you closed, starts over on a new branch. The branch is kept and the worktree removed, unless it holds changes that couldn't be committed, such as when a commit hook refuses them: then it is kept and the panel says where. Each attempt gets a new worktree folder.

It creates its five labels in each repo the first time. If GitHub refuses a label change or comment, autopilot tries it again on each check until it goes through. At most `maxRunning` builds run at once and `maxPerDay` start in any 24 hours, both caps you set. You can change the cap on builds a day in the panel too: it counts from the next build, and stays in place of `maxPerDay` until you set it back to that. **Autopilot** in the right panel shows whether it is on, when it last checked, those caps, and each build with links to its issue, session and PR. A goal waiting on you shows **Refine goal** and an **Edit goal** link to the issue. **Pause** stops new builds from starting, and **Check now** checks GitHub straight away. Stopping a build's session, or the dashboard stopping mid-build, moves the issue to `autopilot: needs-you` with its work saved on the branch (on shutdown this happens at the next start, and nothing more runs in between); label it ready again to carry on from that branch. Changes to the `autopilot` config take effect on the next start.

### Apps

The orchestrator builds a whole app, or an epic in a repo you already have, from a charter you write, and keeps you out of the loop. You make, follow, change and finish each one in the dashboard, from **Apps** in the right panel.

**New epic** opens a page in the middle of the dashboard. Give it a name, pick where it's built (a new repo, or one of yours), and write its charter: what it is and who it's for, its non-goals, its constraints, and what done means. Or say what you want in a few sentences and click **Write the charter**. A model with no tools drafts it and marks what it assumed; for a repo of yours it's given the README, agent instructions and file list from its main branch. Say what to change and click **Revise the charter** for another go, or edit it yourself. **Save draft** keeps it for later with nothing made. **Start** sets it going:

1. **Repo.** It makes a folder named after the app under `apps.folder` (by default beside this repo), commits your charter as `CHARTER.md`, and makes a GitHub repo for it with your `gh` sign-in, private unless `apps.private` is false. If you already have a repo by that name, it takes the next free one (`-2`, `-3`).
2. **Setup.** An agent session in the new repo picks the stack, adds `AGENTS.md`, writes acceptance tests under `acceptance/` from what your charter says done means, and names the build checks and the acceptance command in `.switchboard/app.json`. The acceptance command must name the `acceptance/` folder itself, not a package script a later build could change. Its work goes straight to the main branch, and only while the app's checkout has the main branch checked out.
3. **Check.** In a throwaway checkout of the branch it's built on, it runs the build checks and then the acceptance tests. Once they pass, a model judges the app against the charter.
4. **Plan.** A model reads the charter, what the check found, the goals so far and the repo's files, and files the next goals as issues with a `## Goal` section: one pull request's worth of work each. It picks as many as `autopilot.maxRunning` leaves room for, out of goals that don't need each other's work and don't change the same files. Work that builds on a goal in progress waits until that goal has merged.
5. **Build.** Autopilot builds those issues at the same time, each in its own agent session, worktree and branch, toward its goal, with `acceptance/` and `.switchboard/` locked and merging on, so the pull request merges itself once the checks pass, another maker's model judges the goal met, and Copilot's review, when your credits allow one, has been worked through. As soon as one merges it checks the app again and plans more to go beside the rest. A goal whose issue was closed some other way goes straight to the next check.
6. **Rewrite.** A goal whose build hands it back to be refined, such as one that contradicts itself, is never built again as it is: building it again, or rewriting it from the same charter, would only come back the same way. It waits for you as a question about that goal, and the others go on. Once you answer, your answer goes into the charter, and the goal is rewritten from it, narrowed or clarified, and built again on the same branch.
7. **Test fix.** A build that says a locked acceptance test is wrong doesn't come to you. Once the goals at work are over, a setup agent checks the test against the charter. If the test is wrong, such as a bug in the test itself, the agent fixes it, changing only `acceptance/` and `.switchboard/` (straight to the main branch of a new app, or by a pull request that merges itself in a repo of yours), and the goal is built again on its branch. If the test is right, the goal is rewritten from the charter with the agent's reasons, which the charter alone didn't give, and built again. A goal whose builds keep saying so comes to you after two such checks.

It repeats until the acceptance tests pass and the judge finds the charter met. Then the app is **Done**; **Check again** goes round once more, such as after you edit the charter on GitHub, which the orchestrator pulls before each step. Answering a question a finished app left open checks it again by itself, since your answer changed its charter.

To build an epic in a repo you already have, pick it under **Repo** on that page, which lists the git repos in your `workspaces.roots` folders. The charter then says what to add or change. Your main branch stays as it is, so you can compare the two, and these parts differ:

- **Repo.** It makes no repo. It makes a branch named `autopilot-develop` from the main branch as it is on GitHub, or `autopilot-develop-2` and so on if that has an earlier epic's work on it, and pushes your charter to it as `CHARTER.md`. Every worktree and branch is made from that one, and the setup and each goal merge into it.
- **Setup.** The agent works in a throwaway worktree, so your own checkout is never touched. It keeps the code and instructions that are there, adds the acceptance tests, and names the repo's own checks in `.switchboard/app.json`. Once those checks pass without changing any file in the repo, it opens that as a pull request and merges it into `autopilot-develop`. If that branch has moved on by then, the setup starts over on it.
- **Done.** Once the charter is met, it opens one pull request from `autopilot-develop` into your main branch, linked from the app as **Final pull request**. It never merges that one; you do. Goals' issues stay open until then, since merging it is what closes them. If you change the charter before merging, it carries on and updates the pull request. If you change it after, it starts a new branch from main.

Otherwise it goes like any other app, so each goal merges into `autopilot-develop` without your review, and without waiting for the repo's own CI. Changes made to main meanwhile aren't brought in, so if you work there too, the final pull request may have conflicts. An app that was started on your main branch, before it kept to one of its own, moves to one before its next step. It doesn't change how issues you label `autopilot: ready` there are built. Model Switchboard's own repo can't be picked, and a repo can hold one app at a time, however many clones of it you have: remove a finished one from the list to start the next.

**Open** on an app brings up its page: how far it has got, the questions waiting on you, its goals with links to each one's issue, session and pull request, what the last check found, and the charter. **Edit** changes the charter at any time. Your edit is pushed before the app's next step, which waits for the goals being built to be over. Then, before the next goal, an agent brings the acceptance tests in line with it, since builds can't change them: straight on the main branch of a repo the orchestrator made, and by a pull request that merges itself in one of yours. A finished app goes round again. If the charter changed while you were editing, such as from an answer you gave or a draft you saved in another tab, saving is refused and your text stays in the box. If it changes on GitHub while your edit waits to go in, the app asks you before your edit replaces it. An edit you make on GitHub instead is read too, but leaves the acceptance tests as they are.

You hear from it only when the charter can't settle something: a decision the planner, the setup or a goal rewrite needs, a goal whose build handed it back to be refined (other than over a locked test, until two checks of the tests haven't settled it), a goal whose build has failed `apps.goalTries` times, a step that has failed three times in a row (after waiting two, then four minutes), or an app that has filed `apps.maxGoals` goals. Each shows in the panel with a box to answer it. A question about the charter is also laid out as a choice: a model with no tools reads the charter and the question (and, for a goal that came back, why its build did) and says in a line what you're deciding, gives two to four answers with what each means, and recommends one with the reason. The page lists every option with the recommended one picked and a box to add to it or answer your own way, and the panel offers the recommendation in one press. The question as asked stays a fold away. Until the options are in you can answer in your own words, and if no model gives them, that's how you answer. A question one press answers, such as trying a step again, gets none. A question about one goal holds only that goal, and the others go on. Your answers to charter questions are added to the charter under **Decisions** and pushed from a throwaway checkout, so later steps and agents see them, and nothing else in the app's checkout goes with them. The orchestrator always reads the charter from GitHub, on the branch the app is built on, so it doesn't matter what you have checked out in the app's folder. The app keeps going on other work while a question that doesn't block it waits. It never plans anything that needs money spent, an account or key made, anything deployed or published, or a legal decision; those come to you as questions.

Builds go through autopilot, so its pause and caps apply, the one on builds a day included: raise it in the Autopilot panel for an app to move faster. `autopilot.maxRunning` is how many goals are built at once: at 1, they go one after another. Autopilot doesn't need `enabled` for this, since the orchestrator hands it issues directly. **Pause** on an app lets its current step finish and starts no other. **Remove**, offered once an app is paused or done, takes it off the list and keeps its folder and repo. Its state is in `data/apps.json`, which holds a charter only while it's a draft or an edit waits to be pushed, and a restart carries on from the step it was on.

## Configure

Setup saves your instructions, the MCP servers you added and whether setup is done to `data/settings.json` (`SWITCHBOARD_SETTINGS` moves it). Keys never go there, only to `.env`.

Everything else personal is in [`config/switchboard.yaml`](config/switchboard.yaml):

- `accounts`: `liveUsage` to read real usage from the provider, and optional caps of your own per window (`minute`, `hour`, `5h`, `day`, `week`, `month`) in requests, tokens or USD, such as a monthly API budget. `limitScope: model` is for providers that keep a quota per model: a limit error then pauses only the model that hit it.
- `backends`: model, adapter, trust level, price, 0-10 skill scores per task, and `efforts`, the reasoning effort levels the model accepts. Shared fields live under `templates` and merge into each backend with YAML `<<` merge keys. A model id with `{effort}` names the level itself, as Antigravity's ids do.
- `router.decisionBackends`: which models make the routing decision, in order. The first is [TypeSafe Jev](https://openrouter.ai/docs/guides/community/jev), a decision model on OpenRouter's Decisions API: it answers typed questions with probabilities instead of writing text, takes about 150 ms and costs about $0.00006 a decision. Microsoft-Decision-1.1, Gemini Decision 1, GPT-6 Luna Decisions and the Perplexity Decider are set up too (`decide-*` backends); put one first to use it instead. Decision models have no skills, so they are never routed a prompt, and being third-party hosts they are skipped for private prompts, which the trusted chat deciders after them handle. A decision model's pick counts by how confident it is: a sure pick stands, while a near-even split across the options leaves the choice mostly to the app's own scores.
- Model list prices come from [OpenRouter's public model list](https://openrouter.ai/api/v1/models), read once a day with no key; a backend's `price` fills in for models the list doesn't have. They show how heavy each model is, also on a subscription, where a heavier model costs more in the score and the decision model reads each option's price next to the typical one's.
- Benchmarks come from [Artificial Analysis](https://artificialanalysis.ai)'s free Data API, read once a day when `ARTIFICIAL_ANALYSIS_API_KEY` is set in `.env` (a free key from their site; the free tier allows 100 reads a day, and the list takes one or two). Each model's Intelligence Index, which sums up nine evaluations across knowledge work, coding, science and general knowledge, goes to the decision model next to the config's skills, which it is told are estimates. The measured output speed, ranked against every model on the list, replaces the backend's `speed` in the score. Artificial Analysis lists a model once per effort it measured, such as "GPT-6.2 Astra (Max)"; a backend gets the highest one among its `efforts`. Backends are matched by `model`, ignoring punctuation and a `thinking` suffix; set `benchmarkModel` on a backend whose model id names it differently. A model the list doesn't have keeps the config's numbers, and the decision model is told it has no benchmark. Artificial Analysis has no coding score on the free tier and doesn't measure chat or writing quality, so the skills still rank tasks. Its terms ask for a credit, so the dashboard links to it wherever its numbers show.
- Model lists come from each provider, read at startup and then hourly: `agy models` for Antigravity, and the models endpoint of each API account whose key is set (OpenAI-compatible hosts, Gemini, Anthropic). Claude Code, Copilot and Codex have no command that lists models, so their lists stay in the config. A configured model the provider no longer lists shows as unavailable with that reason. A chat model the provider lists that no backend runs appears in the Model menu under its account, named the provider's way, so you can pick it; auto routing skips it until you give it a backend with skill scores here. A metered account's added model is priced from OpenRouter's list when the list has it, and otherwise counts nothing against your budget.
- `workspaces.roots`: folders whose subfolders the folder picker offers. The default, `..`, is the folder this repo sits in, where your other repos usually are. `~` is your home folder.
- `apps`: where new app repos go (`folder`, default `..`), whether their GitHub repos are `private` (default true), `maxGoals` an app may file before it asks you (default 40), and `goalTries`, the builds that fail before a goal comes to you (default 3; a goal handed back to be refined comes to you at once); see [Apps](#apps).
- `autopilot`: off by default. `repos` (each a `folder`, its `checks`, and optionally `locked` paths and `autoMerge`), `pollMinutes`, `maxRunning`, `maxPerDay`, `fixRounds`, `labelers` and `askMinutes`; see [Autopilot](#autopilot). With `enabled` off, autopilot still hands back builds a restart cut short and retries issue updates, since builds can also be started without polling.
- `mcpServers`: any stdio MCP servers, on top of those added in setup. The default expects `prompt-library-mcp` in the folder beside this repo.

Relative paths in the config, such as `..` and `../prompt-library-mcp/server.js`, resolve from the main checkout. So run from a git worktree, such as one under `.claude/worktrees`, they still point at your other repos rather than at the other worktrees. Without git, or outside a git repo, they resolve from the folder the app runs from. The usage database, settings and sessions under `data/` stay per checkout, so worktrees don't share them.

To add a model from an OpenAI-compatible host, add a backend with `adapter: openai`, a `baseUrl` and an `apiKeyEnv`; its account then shows in setup with a field for that key. To add another decision model, add a backend with `adapter: decisions`, `baseUrl: https://openrouter.ai/api/alpha`, an `apiKeyEnv` and empty `skills`. On either adapter, `extraBody` adds request fields the host understands, such as OpenRouter's `provider` settings.

### What the limits can and cannot see

Accounts with `liveUsage` show the provider's own numbers, including usage from other apps, checked at most once a minute, or every 5 minutes for Claude:

- **`copilot`** reads the AI credits used this month with the GitHub sign-in the Copilot CLI uses: `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN` if set, otherwise `gh auth token`. GitHub reports only the billing source selected under "Usage billed to" in your Copilot settings, and has no API to change it. If you have more than one source, use **Change billing source** on the Copilot card to open that setting, switch it, then press **Check now** to read the new source's credits straight away.
- **`claude`** reads the percent used of the 5-hour and weekly limits, and of any weekly limit Claude sets for one model family (such as Fable, Opus or Sonnet), with the Claude Code sign-in in `configDir`, or `~/.claude` when that is empty. A family's limit covers every backend on the account whose model id names it, such as `claude-fable-5-2` for Fable: when it runs out, only those backends are skipped. A family limit that no backend on the account uses isn't shown. On macOS the default sign-in is read from the keychain. The dashboard never refreshes this sign-in; Claude Code does that whenever it runs, so if it has been idle for a while the panel asks you to run `claude` once. Claude turns usage reads away (HTTP 429) when asked about once a minute, and Claude Code reads the same sign-in's usage too, so it is checked less often.
- **`codex`** reads the percent used of each Codex plan window, any per-model limits, and the credit balance with the ChatGPT sign-in in `configDir` (`CODEX_HOME`), or `~/.codex` when that is empty. Like the Claude sign-in, the dashboard never refreshes it; running `codex` does. A balance has no total to measure against, so the card shows the credits left without a bar.

All three read endpoints that the providers' own apps use. They are not documented APIs, so if one changes or a sign-in is missing, the panel shows no numbers and says why. It never fills the gap with a guess. If a provider rate-limits the reads, the dashboard waits as long as it asks (its `Retry-After`), or doubles the wait after each refusal in a row, up to 30 minutes, before asking again, even when you press **Check now**. The card keeps the last good numbers for up to 15 minutes and says when it checks next.

Limits in the config are caps you choose, such as the monthly API budgets, and the ledger counts only calls made through this app against them. An account with neither live usage nor a cap of yours, like Gemini Pro (Antigravity) or the free Gemini API, shows no numbers and is treated as available; the decision model is told its usage is not reported. Usage there, and in other apps, is invisible until the provider returns a limit error, and then the account is paused until its reset.

A call you stop, or one that times out, is still billed for what the model read and wrote before it stopped. The ledger prices such a call from the usage its provider had reported by then. If the provider had reported none, the cost is unknown: the budget doesn't count it, and the card says how many calls that is and that you may have spent more than shown. Your provider's own billing page has the full amount.

Antigravity keeps its own quota for each model group, separate from the usage page in the Gemini app, so that page can show 1% used while `agy` reports "Individual quota reached". Its account has `limitScope: model`, so the limit pauses only the models that hit it, until the reset `agy` reports ("Resets in 4h48m33s"), and its other models stay routable. Agent work spends this quota fastest, since an agent makes many model calls for one prompt.

Paid overage is never used automatically: an account at its included allowance is skipped even if the provider would bill extra usage.

## How routing works

1. Detect private content and required input types.
2. Read live usage for accounts that have it, if the last check is over a minute old (5 minutes for Claude) and the provider isn't rate-limiting reads.
3. Drop backends that are missing, paused, out of quota, untrusted for this prompt, or unable to do the task.
4. Score the rest on skill, remaining quota, cost, speed (measured by Artificial Analysis where it has the model) and your priority. Remaining quota counts more the larger the task: a hard or long prompt, or agent work in a folder, steers clear of accounts running low, while a small prompt barely minds and can use up what is left there.
5. Ask the decision model to choose from the 15 top scores, along with the task type and how hard the prompt is. It sees each account's quota left, or that the account reports none, each model's Artificial Analysis Intelligence Index and speed when there is one, and whether the prompt is agent work. An invalid or refused answer falls back to the top score, and so does a pick under 20% quota left for a large task while another backend has more.
6. Pick each backend's effort: your choice, or one matched to complexity (low, medium, high), a step higher for Best quality and lower for Save quota or Fastest, clamped to a level the model accepts. A level the provider turns down is retried once at the model's default.
7. Run the choice and fail over on limits, auth errors and outages, to the best backend of each other account first, then the rest. A limit pauses its account or model and never counts against `router.maxFallbacks`, so a prompt only stops on limits once no eligible backend is left; other failures stop after that many fallbacks. A model you pick in **Model** hands the prompt on only when it hits a limit, to the ranked backends in the same order; a rerun never falls back.

A refusal is shown rather than retried on another provider. A reply that a limit cuts off midway is dropped and answered again in full by the next backend, never spliced with its output; one that fails midway for any other reason stops there. An agent that takes over from one that stopped partway is told the folder may already hold some of the changes.

## Run on a server

The dashboard can run around the clock on a Linux server, such as a VPS, so autopilot keeps building issues while your computer is off. It needs no changes for that: it opens no browser where there is no screen, and it still listens only on `127.0.0.1`, so you reach it through an SSH tunnel. [`deploy/systemd`](deploy/systemd) has a service for the dashboard and a timer that keeps it up to date, written as systemd user services so nothing runs as root.

1. **Prepare the server.** Install Node.js 24 or later, git and the [GitHub CLI](https://cli.github.com). Give the dashboard a user of its own, since its agents run with approvals skipped and can read anything that user can, and about 4 GB of memory or more, since an agent and the checks' `npm ci` and tests run side by side. The user needs an SSH key with no passphrase that can read `grffn9/model-backends`, such as a deploy key on that repo, and a git identity, since the agents and autopilot commit:

   ```bash
   git config --global user.name "Your Name"
   git config --global user.email "you@example.com"
   ```

2. **Install it and sign in.** Clone the repo into the user's home folder as `~/model-switchboard`, where the units expect it, and run `npm ci`. Clone `prompt-library-mcp` beside it if you use it. Copy your `.env` over, or paste keys in setup later. Then install each CLI you use and sign in to it on the server; a CLI that isn't there just shows as unavailable. Sign-ins can't be copied from a Mac, which keeps Claude's in the keychain:
   - **Claude:** `claude auth login` prints a link to open on your own computer. If the code it gives you there doesn't finish the sign-in, look at the link's `redirect_uri`: when it is `http://localhost:<port>/…`, reconnect with `ssh -L <port>:localhost:<port> your-vps`, run it again and open the new link. A `claude setup-token` token doesn't work here, since the dashboard keeps `CLAUDE_CODE_*` variables away from the CLIs, and live usage reads the sign-in file that `claude auth login` writes.
   - **Codex:** `codex login --device-auth` gives you a code to enter on your own computer. Turn on device code sign-in in your ChatGPT security settings first, or copy `~/.codex/auth.json` from a computer where you are signed in; it holds your tokens, so treat it like a password.
   - **GitHub:** `gh auth login` gives you a code to enter on GitHub. Autopilot and Copilot's live usage use it.

3. **Run it as a service.** Copy the files in `deploy/systemd` to `~/.config/systemd/user/`. The dashboard finds programs only on the `PATH` set in the `.service` files, so check that it covers every folder `command -v node git gh claude codex copilot agy` prints. To hear when it needs you, set `SWITCHBOARD_ALERT_URL` in `.env`, as [Alerts](#alerts) describes. Then:

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now model-switchboard.service model-switchboard-deploy.timer
   sudo loginctl enable-linger "$USER"
   ```

   Lingering starts the services at boot and keeps them running after you log out. `journalctl --user -u model-switchboard -f` follows the dashboard's log.

4. **Open the dashboard** from your computer through a tunnel, `ssh -L 4319:localhost:4319 your-vps`, at <http://localhost:4319>. Finish setup there, turn autopilot on in `config/switchboard.yaml`, and restart with `systemctl --user restart model-switchboard`.

### Updates

The deploy timer checks 15 minutes after each check ends whether the branch the server runs has new commits upstream, such as an autopilot PR you merged. When it has, [`src/deploy.ts`](src/deploy.ts):

1. Pauses autopilot, so no new build starts, and waits up to 12 hours for every build and running session to finish, since a restart would cut them short. If it can't tell what the dashboard is doing, such as when a request times out, it keeps waiting rather than assume it is idle.
2. Fast-forwards the checkout, runs `npm ci` if `package.json`, `package-lock.json` or `.npmrc` changed, waits again for anything started meanwhile, and restarts the dashboard.
3. Resumes autopilot once the dashboard answers. A pause you set yourself stays.

If `npm ci` fails, or the new version doesn't answer within 2 minutes of the restart, it goes back to the commit it was on, restarts that, and skips the failed commit until a newer one lands. An update or rollback cut short, such as by a reboot, is finished by the next check, which runs `npm ci` and restarts whatever changed. It only fast-forwards and never discards anything: your local edits, such as to `config/switchboard.yaml`, are kept, and an update that changes a file you edited isn't applied, with the log naming the file. `journalctl --user -u model-switchboard-deploy` shows what each check did. To run one by hand, or on another system, give it the command that restarts your dashboard:

```bash
npm run deploy -- systemctl --user restart model-switchboard.service
```

### Alerts

Set `SWITCHBOARD_ALERT_URL` in `.env` and the dashboard tells you when it needs you. An [ntfy](https://ntfy.sh) topic such as `https://ntfy.sh/<a-long-random-name>` pushes to the ntfy phone app, a Slack or Discord webhook posts to its channel, and any other URL gets a JSON POST with `title`, `message`, `link`, `priority` and `text`. For an ntfy server of your own, also set `SWITCHBOARD_ALERT_FORMAT=ntfy`, since its URL can't tell. Anyone with the URL can post to it, and anyone who knows an ntfy.sh topic can read it, so treat it like a password. Send a test with `npm run alert -- test`, then restart the dashboard.

Each event alerts once:

- **Autopilot needs you:** an issue it handed back as `autopilot: needs-you`, linked. The issue's comment says why.
- **A sign-in expired or was revoked:** an account's Claude, Codex or GitHub sign-in is missing, expired or rejected, so its usage can't be read. While alerts are on, the dashboard reads usage every 5 minutes, even with no one using it. You hear again only after a reading has worked in between.
- **The dashboard crashed:** `model-switchboard.service` runs `model-switchboard-alert@.service` through `OnFailure=` each time it fails. A crash loop sends one alert, then none until the dashboard has stayed up for 10 minutes.
- **A deploy failed or was rolled back:** once per distinct failure, so an update refused every 15 minutes for the same reason alerts once. A deploy that works, or finds nothing to do, clears them.

An alert never carries prompt or issue text; one from autopilot names the repo and issue number instead. Values of environment variables that look secret, and the alert URL, are taken out of every alert, and the URL is removed from the environment the dashboard's CLIs, MCP servers and checks inherit. An alert that can't be sent is tried again for a day, and what was sent is kept in `data/alerts.json`, so a restart doesn't send it twice.

### What still needs you

Autopilot never merges, so its PRs wait for you or your own merge step, and issues it gives up on are labelled `autopilot: needs-you`. The dashboard never refreshes the Claude and Codex sign-ins; their CLIs do that each time they run, so a busy server keeps them fresh, but a sign-in that is revoked, such as by a password change, takes that account out of routing until you sign in again. With `SWITCHBOARD_ALERT_URL` set, you hear about both, and about crashes and failed deploys, as [Alerts](#alerts) describes; PRs waiting for your review don't alert, so check GitHub for those. Without it nothing alerts you, so check the dashboard now and then.

## Security

The server binds to `127.0.0.1` and rejects other hosts and cross-site requests, because it can spend your quota. Setup can write only the variables the config uses for API keys and sign-in folders to `.env`, one line each, so a request can't set something like `NODE_OPTIONS` that would run code on the next start. `.env` and `data/settings.json` are created readable only by you. On a VPS, reach it through an SSH tunnel:

```bash
ssh -L 4319:localhost:4319 your-vps
```

In a chat, CLI backends run with tools disabled in an empty folder, so a routed prompt can only produce text. In a session with a folder they run there with tools on and approvals skipped, so pick only folders you would let Claude Code or Copilot change on their own; an agent that times out (after two hours) is not restarted on another backend, since it may have changed files. API keys are removed from their environment in both cases, which also stops a subscription CLI from silently billing an API key. Prompt text is not stored in the usage database. Sessions, prompts included, are saved as JSON under `data/sessions` on this machine (`SWITCHBOARD_SESSIONS` moves them), and deleting a session removes its file. Live usage checks send the GitHub token only to `api.github.com`, the Claude Code sign-in only to `api.anthropic.com` and the Codex sign-in only to `chatgpt.com`, and none appears in the dashboard's API. Autopilot builds only issues labelled ready by the GitHub accounts you list or issues the app orchestrator filed from your charter, merges only in repos marked `autoMerge` and never in this one, before which it reads your Copilot credits from `api.github.com` and passes only Copilot's own review comments to the agent, pushes and opens PRs itself with your `gh` sign-in rather than leaving that to the agent, and runs check commands without API keys or GitHub tokens. Its state, with issue titles but no issue text, is in `data/autopilot.json`. Alerts go only to the URL in `SWITCHBOARD_ALERT_URL`, which no CLI, MCP server or check can see, and carry no prompt or issue text. The goal stays in the issue on GitHub, and the only issue edit autopilot makes is adding a drafted goal to the end of the body. The app orchestrator makes repos only from the Apps panel, under `apps.folder`, with names it takes from your app's name, and keeps its state without your charter in `data/apps.json`; the charter lives in the app's repo. Its setup agent runs in the new repo with tools on and approvals skipped, like an agent session, and pushes straight to that repo's main branch. In a chat, Codex runs with every tool feature off, web search off and a read-only sandbox, and ignores your Codex config and rules, so it can't load your MCP servers or plugins.

## Develop

```bash
npm test
npm run lint
npm run typecheck
npm run format
```

The connection layer (the adapters, availability checks, live usage, the usage ledger, provider setup and keeping API keys out of CLI environments) comes from [`model-backends`](https://github.com/grffn9/model-backends), pinned to a tag in `package.json`, and its tests live there. This repo keeps the router, the engine, the Decisions API adapter and the dashboard. To change the connection layer, change `model-backends`, tag a release and bump the pin here.
