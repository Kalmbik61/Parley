# Agents that start on their own

This guide is about agents that run without you typing into a terminal: on a timer, from a board card, or as a room recipe.

## Why

Hand over work that repeats, has a clear answer and is easy to check: looking through new commits, finding stale docs, fixing a
described bug on a separate branch.

Keep work that needs a conversation, a product decision or a risky change. An agent that nobody watches cannot ask you to clarify.

## Quick start: a commit review every weekday

1. Open **Agents** in the left sidebar, click **New agent** and pick the **Commit watcher** example.
2. Check the form and click **Save**. The mode is **Reads and reports**, and it may read **Files** and **Git history**.
3. On the agent's card, click **Schedule**. Keep **On a timer**, pick **Weekdays** and set **At** to `09:00`.
4. Pick **Project** and **Provider** (for example Claude). In **Task** write:
   `Look at the 20 most recent commits. Flag the risky ones and give their hashes.`
   Keep **Stops after** at 7 days and click **Save**.
5. To check it right away, click the play button (**Run now**) in the schedule row. Read the result in
   **Agents → Runs**.

A run keeps no memory of earlier runs. Say in the task how far back to look.

## Describe it: a session writes the agent for you

Under **Agents → New agent → Describe it**, say what the agent should do, pick the project, provider and mode of the new agent,
and click **Write the agent**.

- A session starts and writes the agent. You see its terminal under the status line; there is no separate tab or sidebar row
  for it. A provider without a terminal shows **Open session** instead.
- When the status says **Needs your answer**, answer the question or the permission request right in that terminal. There is no
  time limit.
- You can go back or switch tabs. The list shows a **Writing an agent…** card; click it to return to the terminal. **Cancel**
  stops the session and drops its proposal.
- When the session reports done, Parley saves the agent, closes the session and shows the agent in the list. Nothing runs by
  itself: open the card to check the instructions, then run or schedule it.
- If you see **The session did not write an agent**, read the last output, then click **Try again** to get the form back with
  your text, or **Close session**. If saving failed, the proposal stays under **Proposed by agents**.

Proposals made by your other sessions still wait under **Proposed by agents** for **Review** and **Save**.

## Choose a mode

| Mode | What it does | What you get | Time limit |
|---|---|---|---|
| **Reads and reports** | Reads tracked files and git history. Changes nothing. Creates no card. | A report in **Agents → Runs** | 10 minutes |
| **Works in a session** | An ordinary agent session started through a board card | A live session and a card in Review | No fixed limit |
| **Works on its own** | Works in a copy of the project made from its last commit. Asks no questions. | A branch `agent/<card>-<attempt>` and a card in Review | 60 minutes per attempt |

**Works on its own** needs a git project with at least one commit.

### Which providers can run which mode

| Provider | **Reads and reports** | **Works in a session** | **Works on its own** |
|---|---|---|---|
| Claude, GLM, your own providers that run through Claude Code (for example DeepSeek) | Yes | Yes | Yes |
| Codex, Qwen Code, Kimi Code | Yes | Yes | Yes |
| OpenCode, Grok Build | Not yet | Yes | Not yet |

- **Works on its own** needs macOS. The one exception is a Claude subscription without a connected token.
- **Reads and reports** on Codex, Qwen Code and Kimi Code needs macOS too: the run goes in Parley's sandbox and uses your
  subscription sign-in in that CLI. Codex and Kimi Code have no turn limit; the 10-minute limit stops them.
- An extra subscription account cannot **Work on its own**, and an extra Codex account cannot run **Reads and reports**.
- Minimum versions for **Reads and reports**: Claude Code 2.1.337, Codex 0.177.1, Kimi Code 2.8.1, Qwen Code 0.29.6.
- Minimum versions for **Works on its own**: Claude Code 2.1.345 (also for GLM and your own providers), Codex 0.177.1,
  Kimi Code 2.8.1, Qwen Code 0.29.6.

If a provider cannot run a mode, the form says why.

## How an agent starts

```mermaid
flowchart TD
  run["Run"]
  timer["Schedule: On a timer"]
  assign["Card: Assign an agent"]
  column["Column rule"]
  recipe["Recipe"]
  direct["Direct run"]
  card["Card on the board"]
  room["Room with several agents"]
  report["Report in Agents, Runs"]
  review["Card in Review: report or branch"]
  decision["Result that you accept"]

  run -- "Reads and reports" --> direct
  run -- "other modes: at once" --> card
  timer -- "Reads and reports" --> direct
  timer -- "other modes: in 2 minutes" --> card
  assign -- "in 2 minutes" --> card
  column -- "in 2 minutes" --> card
  recipe --> room
  direct --> report
  card --> review
  room --> decision
```

- **Run** (on the agent's card) uses its saved timer. If the agent has several timers, pick one. To give it a new task, use
  **Run a different task**. For an agent with no timer, **Run** already opens this form. Pick the project, provider and task,
  and for the session modes pick a workspace as well. Parley makes a board card from the first line of the task in those modes.
- **Schedule → On a timer.** The same, at the times you set.
- **Assign an agent** (on a Backlog card; the button reads **Delegate…** after the first time). Pick one of your agents under
  **Your agents**, then click **Delegate**. The card starts in 2 minutes. Until then it shows **Start now** and **Cancel**.
  **Reads and reports** agents are not listed here; they run from the Agents tab.
- **Column rule.** A card entering a column starts an agent. See [A pipeline on the board](#a-pipeline-on-the-board).
- **Recipe.** A team of agents in a room. See [A pipeline in a room](#a-pipeline-in-a-room-recipes).

## On a timer

Click **Schedule** on the agent's card, or **New schedule** in **Agents → Schedules**.

| Field | What it means |
|---|---|
| **When** | **Every hour**, **Every day**, **Weekdays**, **Mondays**, **Every 30 min** or **Other…**. Times are your local time. |
| Interval | 15 minutes to 7 days in every mode. The form estimates the number of starts per day and shows the upcoming times. |
| **Workspace** | Required for the two session modes: the card and the session belong to it. |
| **Provider** and **Model** | Choose the provider and optionally a specific model. Otherwise the provider's default model is used. |
| **Stops after** | 7 or 30 days. Then the schedule pauses. **Resume** starts a new period. |
| **Task** | What to do each time, up to 2000 characters. |

Saving a timer gives it permission to start while Parley is open. Click **Run now** in an active timer's row to use its saved
task, project, workspace, provider and model. The run appears in the timer's **History**, and its next scheduled time stays the same.

Older **Works in a session** timers stay paused until you open **Edit** and save them again. If your provider requires folder
trust, confirm trust for the project folder before the timer can run.

If you've already granted trust to the exact project in Parley, a Claude timer uses that trust. At launch, Parley records
it in the Claude profile it uses, just as it does for a regular session. A nested Git repository needs its own trust even
if its parent folder is already trusted.

- **You closed the window.** Parley keeps running, and so do schedules.
- **You quit Parley (⌘Q).** It asks first if sessions are live. Then it stops its host, with all sessions and runs. Nothing starts
  until you open it again.
- **The Mac slept, or Parley was not running, at the due time.** After wake or start, the schedule runs once, usually within a
  couple of minutes. Missed times are not made up. The next time is counted from now. A weekday schedule that missed Friday can
  therefore run on Saturday. If the schedule's period has ended by then, it pauses instead. Parley does not keep the Mac awake.
- **A card's countdown ran out while the Mac slept or Parley was closed.** If you were away 30 minutes or less, a new countdown
  starts. If longer, the card stays in Backlog with "Not started: Parley was closed or the Mac was asleep when it was due". Click
  **Start again**.

Editing a schedule makes it active again and restarts its timer.

### When a time is skipped

The row's last result says `skipped`, with the reason. Several identical skips in a row are written once. The schedule tries again
at the next time.

| Reason | Meaning |
|---|---|
| `previous run still going` | The last run has not finished. |
| `previous card still open` | The last card from this schedule is still waiting or working. |
| `low memory` | The Mac is under critical memory pressure. |
| `daily time limit reached` | All **Reads and reports** runs used 180 minutes in the last 24 hours. |
| `provider limit nearly used` | A recent subscription reading shows 90% used or more. |

### When a schedule pauses

When Parley pauses a schedule, it shows a notice. For most pauses, fix the cause, then click **Resume**.

| Status | Why |
|---|---|
| `paused` | You paused it. |
| `paused · failed several times in a row` | 3 failed **Reads and reports** runs in a row. |
| `paused · the agent needs your attention` | The run ended asking for a person. |
| `expired · Resume starts a new period` | **Stops after** passed. |
| `paused · the agent file changed after the schedule was saved; Resume accepts the new file` | You edited the agent. |
| `paused · the agent file is missing or not valid` | The file was removed or broken. |
| `paused · something outside the agent's tools ran` | A safety stop. It also pauses other schedules on the same CLI. |
| `paused · the workspace is archived` | Its workspace is archived. |
| The timer can't use its saved provider or target | Check the explanation in **Schedules**, then choose a compatible provider or workspace. |
| `paused · the card could not run` | The card failed, or the provider or workspace was not ready. |
| `paused · the card needs your attention` | For example the session reported failed, or showed no activity for 2 hours. |

## A pipeline on the board

A column rule starts an agent when a card enters **In progress** or **Review**. This gives a two-step chain.

```mermaid
flowchart TD
  backlog["Backlog"]
  drop{{"You: drop the card on In progress"}}
  work["Agent 1 works"]
  review["Review"]
  start{{"You: click Start on the card"}}
  check["Agent 2 reviews"]
  accept{{"You: Accept"}}
  done["Done"]

  backlog --> drop
  drop -- "2 minutes" --> work
  work -- "agent reports done" --> review
  review --> start
  start -- "2 minutes" --> check
  check --> accept
  accept --> done
```

Hexagons are your steps. Boxes are columns and agent work.

### Set up the two rules

1. Create the two agents. The **In progress** rule takes an agent that **Works in a session** or **Works on its own**. The
   **Review** rule takes only **Works in a session**.
2. Open **Board**. In the menu of the **In progress** column choose **Column rule…**, and pick the project if Parley asks.
3. Pick **Agent**, **Provider** and **Workspace**, write the **Rule prompt** and save. The card's text is added to the prompt.
4. Do the same on the **Review** column with the second agent. Each project has one rule per column.
5. Create a card with **New task** and drag it from Backlog to **In progress**.

The dropped card does not start at once. It stays in Backlog for 2 minutes with **Start now** and **Cancel**, then the agent takes
it and it moves to In progress. The card menu has **Start <agent>** as another way to do the same.

### Where the chain stops, and why

When the first agent reports done, the card moves to **Review**. The reviewer does **not** start. The card shows a
**Start <agent>** button instead. On the board, an agent's report never starts the next agent; you do. So a chain of agents
cannot run up your subscription while you are away.

The **Review** rule starts by itself only when you move the card there yourself, with **Move to Review** in the card menu. In
Review, the 2-minute countdown has no **Start now** button.

### What the reviewer receives

- The card's title and details, and your rule prompt.
- The first agent's report, up to 2000 characters.

It does **not** receive the branch name, a diff, or the first agent's worktree. In a git project the reviewer gets its own worktree,
made from the project's current commit. Tell it where to look. For a first agent that **Works on its own**, the branch name has the
card id in it:

```
Find the local branches named agent/<card id>-* (the card id is in this task) with git branch --list.
Review the newest one: git diff HEAD...<branch>. Do not edit files.
```

The reviewer is an ordinary session, so it may ask you to approve these commands.

A first agent that **Works in a session** leaves its changes in its own worktree. They may not be committed, so the reviewer may
not see them. Ask the first agent, in its rule prompt, to commit and to name its branch in the report.

## A pipeline in a room (recipes)

A recipe fills a room with several agents and roles. Use the board for one task with one worker and one reviewer. Use a room when
the task needs discussion, a plan, or several roles.

```mermaid
flowchart LR
  goal{{"You: give the goal"}}
  plan["Lead drafts a plan"]
  accept{{"You: accept the plan"}}
  work["Agents do the items"]
  verify["Items are checked"]
  result{{"You: accept the summary"}}

  goal --> plan --> accept --> work --> verify --> result
```

This is the flow of a **Verified** room such as **Plan & build** (planner, critic, executor in its own worktree, reviewer). The
other built-in recipes are **Debug** (a checklist plan) and **Review** (free discussion that ends in one decision).

Ways to start a recipe:

- ⌘T, choose the recipe in **New session or room**.
- **Assign an agent** on a card, then **Recipe**. The board can start any recipe.
- Ask a session you started yourself to "use the Parley workflow" (a session with no role, or a lead, planner or architect). Only
  recipes where you accept a plan first can start this way, so not **Review**. At most 3 such starts per workspace per hour.

**Your own recipe** is a Markdown file in `.parley/recipes/` of the project. The easiest way to make one: set up the roles and mode
in **New session or room**, then click **Save as recipe…**.

## Examples

### 1. Morning commit review

- **Agent:** Commit watcher (example), **Reads and reports**.
- **Start:** **On a timer**, **Weekdays**, `09:00`, **Stops after** 30 days.
- **Task:** `Look at the 20 newest commits. Flag anything that touches login, payments, secrets or CI. Give the hash and one line of risk.`
- **You get:** a report in **Runs**, or "No risky commits found."

### 2. Stale docs on Mondays

- **Agent:** Docs drift (example), **Reads and reports**.
- **Start:** **On a timer**, **Mondays**, `10:00`, **Stops after** 30 days.
- **Task:** `Compare README.md and the docs folder with the code. List each mismatch with the doc file and the code location.`
- **You get:** a list of mismatches, or "No drift found."

### 3. A bug fix waiting in the morning

- **Agent:** Bug fixer (example), **Works on its own**.
- **Start:** **On a timer**, **Every day**, `02:00`, a workspace, **Stops after** 7 days.
- **Task:**

  ```
  Fix: the date filter drops events from the last day of the month.
  Add a test for it. In your report say which checks you ran and which you could not run.
  ```

- **You get:** a card in Review with a branch such as `agent/b-012-1`, the number of changed files and the report.

Know this before you start:

- For a start at 02:00, keep the Mac awake and Parley open. A missed start can run after wake or when Parley opens again.
- The copy holds committed files only. Installed dependencies are not in it, and in Parley's sandbox the agent cannot download
  them. Expect some checks to be reported as not run.
- Every night is a new card made from the last commit. Delete or pause the schedule after you have the fix, or it does the same job
  again.

### 4. A card through a fixer and a reviewer

- **In progress rule:** Bug fixer, **Works on its own**.
  **Rule prompt:** `Fix the bug described in the card. Add or update a test.`
- **Review rule:** Code reviewer (example), **Works in a session**.
  **Rule prompt:**

  ```
  Find the local branches named agent/<card id>-* (the card id is in this task) with git branch --list.
  Review the newest one with git diff HEAD...<branch>. List bugs and missing tests. Do not edit files.
  ```

- **Start:** drag the card to **In progress**. When it reaches Review, click **Start Code reviewer**.
- **You get:** a branch from the fixer and a review from the second agent. Read the review, look at the branch, then **Accept** and
  merge. The fixer's session is closed, so you cannot return the card to it. To try again, move the card back to Backlog.

## Results and branches

| What started | Where the result is |
|---|---|
| **Reads and reports** | **Agents → Runs**: the report, the steps and the task |
| **Works in a session** | The board card and its session. Changes in a worktree are merged from the **Changes** tab. |
| **Works on its own** | The board card shows the branch name and the number of changed files |
| A schedule or a rule | Its row in **Agents → Schedules** → **History** |

**Agents → Runs** shows runs that need your attention first, followed by work in progress and recent outcomes. Open a row for
its task, report or reason. When **Open session** is available, it selects the session in the **Agents** group of the workspace
it belongs to. That group also has a section for closed agent sessions.

In **Review**, read the report preview on the card and click **View result** for the full report, author, time and artifact
paths when available. **Submitted report** is saved when an agent's report moves that card to Review. It stays tied to that
submission even if the same session later submits a different card. Older cards may show a session report with its source
label when Parley can match it to the card. Some historical cards have no available report.

If a review rule also produced a report, it appears under its own heading. Click **Show changes** to
load the available diff. The panel names its source, such as the session's worktree or the saved result from an agent's copy.
Changes in the shared project folder can include work by other people. You can close the panel and decide whether to
**Accept** or **Return** the card later.

When a run in a session starts from **Run**, a schedule or a column rule in a Git project, the session gets its own worktree by
default. With **Assign an agent** it does so only if you tick **Own worktree**.

A Kimi Code **Works in a session** timer, including **Run now** on its row, runs directly in the shared project folder even in a
Git project. Kimi Code trusts only the exact folder you approved. Its edits can affect uncommitted changes in that folder.

An agent that works on its own never touches your working tree, index, current branch or HEAD. Accepting the card does not merge
anything. You merge the branch yourself:

```sh
git branch --list 'agent/*'              # see the branches
git log --stat HEAD..agent/b-012-1       # commits and files
git diff HEAD...agent/b-012-1            # the changes
git merge agent/b-012-1                  # take them
git branch -d agent/b-012-1              # delete after the merge
git branch -D agent/b-012-1              # or throw the work away
```

If the branch name was already taken, Parley keeps the changes under a `refs/parley/` ref, and the card shows it. List these with
`git for-each-ref refs/parley` and use the ref name in the commands above. If the agent changed nothing, there is no branch.

## Limits and safety

| Limit | Value |
|---|---|
| **Reads and reports** run | 10 minutes; one runs at a time, others queue |
| **Reads and reports** time across all runs, for schedules | 180 minutes in 24 hours |
| **Works on its own** attempt | 60 minutes of clock time, sleep included |
| Timer schedules | 20 |
| Failed **Reads and reports** runs in a row before a pause | 3 |
| Countdown for automatic board cards | 2 minutes. **Run** and **Run now** start without a countdown. |
| Starts from the board, per workspace | 6 per hour, 30 seconds apart |
| Board runs working at once, per workspace | 3 |
| Cards waiting to start, per workspace | 20, for up to 24 hours |
| Attempts for one delegated card | 3 |

The workspace's ordinary launch limits apply too. Runs spend your subscription.

What an agent can see and do:

- **Reads and reports** can read files that git tracks and the git log, as far as you ticked **Files** and **Git history**. It has
  no shell, cannot edit the project, and gets no other tools. Secrets committed to git are readable.
  - Codex, Qwen Code and Kimi Code run in Parley's sandbox: the CLI cannot read the project or your home folder, apart from
    developer tools and the run's own files, and reaches only the provider's addresses. Codex keeps its patch tool, which can
    write only inside the temporary folder of the run.
- A **Works in a session** timer uses your permissions, including when you click **Run now** on its row. The agent can run
  shell commands, use the network, and read or edit files outside the project without waiting for approval. It uses the project's
  settings and the usual Parley tools. Explicit denials in your provider settings and read-only roles still apply.
  If startup fails or the session gives no sign of being ready before the startup deadline, Parley stops the run without
  waiting for your response and shows the reason in **Runs**. The same happens if a question or approval request reaches Parley.
- **Run a different task**, **Assign an agent** and column rules use the CLI's ordinary session permissions in
  **Works in a session** mode, with the usual approval prompts.
  Every **Works in a session** run uses the agent's instructions as its role. The **Files** and **Git history** boxes apply to
  **Reads and reports**.
- **Works on its own** edits its copy without asking. Any question, approval request, sign-in prompt or usage limit stops it, and
  the card returns to Backlog with the reason.
  - In Parley's sandbox (macOS) it writes only to its copy and a temporary folder, cannot read your home folder apart from
    developer tools and the run's own files, and reaches only the provider's addresses.
  - A Claude subscription without a connected token runs in Claude Code's own sandbox instead, and Parley does not limit its
    network further. To use Parley's sandbox, paste a `claude setup-token` token in **Settings → Providers → Claude**.

## If it did not start

| What you see | Why | What to do |
|---|---|---|
| A schedule did not run at its time | Parley was quit or the Mac was asleep | It runs once after start or wake. Keep Parley open. |
| **Save** is greyed out on a schedule | A required field is missing, the provider is unavailable, or the first run would be after the schedule expires | Check the form. Choose an earlier start or 30 days if the first run is too late. |
| Last result `skipped · …` | See [When a time is skipped](#when-a-time-is-skipped) | Usually nothing. It tries again. |
| The schedule is paused | See [When a schedule pauses](#when-a-schedule-pauses) | Read **History** or **Runs**, fix, **Resume**. |
| A reading agent cannot use your provider | **Reads and reports** needs Claude, GLM, your own provider on Claude Code, Codex, Qwen Code or Kimi Code | See [which providers can run which mode](#which-providers-can-run-which-mode). Update the CLI or sign in if asked. |
| The card says "Waits: …" | A board limit, or another card is starting | Wait, or finish other runs. |
| "Not started: Parley was closed or the Mac was asleep when it was due" | The countdown ran out while you were away for more than 30 minutes | **Start again** |
| "Failed: the agent asked a question" or "…asked for an approval" | **Works on its own** cannot ask | Make the task more exact, then **Start again**. |
| "the attempt ran out of its 60 minutes" | The task is too big, or the Mac slept | Split the task, keep the Mac awake. |
| You cannot drop a card on **In progress** | The project has no active rule for that column | Add a **Column rule…**. A rule pauses if you edit its agent: switch it on in **Agents → Schedules**. |
| The reviewer did not start after the first agent | An agent's report never starts the next one | Click **Start <agent>** on the card. |
