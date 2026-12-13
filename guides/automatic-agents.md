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
4. Pick **Project** and **Provider** (a Claude provider). In **Task** write:
   `Look at the 20 most recent commits. Flag the risky ones and give their hashes.`
   Keep **Stops after** at 7 days and click **Save**.
5. Do not wait until 09:00. In **Agents → Schedules**, open the menu of the row and choose **Run now**. Read the result in
   **Agents → Runs**.

A run keeps no memory of earlier runs. Say in the task how far back to look.

## Choose a mode

| Mode | What it does | What you get | Time limit | Providers |
|---|---|---|---|---|
| **Reads and reports** | Reads tracked files and git history. Changes nothing. Creates no card. | A report in **Agents → Runs** | 10 minutes | Claude providers (Claude Code 2.1.337 or newer, GLM) |
| **Works in a session** | An ordinary agent session, started through a board card | A live session and a card in Review | No fixed limit | Providers that can take a role |
| **Works on its own** | Works in a copy of the project made from its last commit. Asks no questions. | A branch `agent/<card>-<attempt>` and a card in Review | 60 minutes per attempt | See below |

**Works on its own** needs a git project with at least one commit. It runs with Claude Code 2.1.345 or newer, and on macOS also with
Codex 0.177.1, Kimi Code 2.8.1 and Qwen Code 0.29.6 or newer, GLM and your own Claude-compatible providers. If a provider cannot
run it, the form says why.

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

- **Run** (on the agent's card). For **Reads and reports** you give a project, a provider and a task, and the run starts. For the
  other modes you also pick a workspace. Parley makes a card from your task and starts it at once. The first line of the task is
  the card's title.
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
| Interval | **Reads and reports**: from 15 minutes to 7 days. Other modes: at most once a day. |
| **Start without me** | Only for the two session modes, and required there. You agree that a session may start when you are not at the Mac. |
| **Workspace** | Required for the two session modes: the card and the session belong to it. |
| **Stops after** | 7 or 30 days. Then the schedule pauses. **Resume** starts a new period. |
| **Task** | What to do each time, up to 2000 characters. |

A schedule runs while Parley is open.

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
| `provider limit nearly used` | A subscription limit window is 90% used or more. |

### When a schedule pauses

When Parley pauses a schedule, it shows a notice. Fix the cause, then switch the schedule on again (**Resume**).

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

For checks and retries that run without a click at each step, see
[Autonomous rooms](#autonomous-the-engine-runs-the-plan).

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

### Autonomous: the engine runs the plan

**Autonomous** is the room mode that needs you the least. In a **Verified** room, the agents in the room do the items and check
each other. In an **Autonomous** room, Parley starts new sessions for each item, checks the result, retries and merges. The lead
writes the plan and does not write code.

**How to turn it on.** In **New session or room**, add at least two agents, keep **Put them in a room** on, and set **Mode** to
**Autonomous**. To keep the setup, click **Save as recipe…**. No built-in recipe is autonomous. You can also change the mode of
an existing room in its plan panel.

**What you do:**

1. Give the lead the goal.
2. Read the lead's plan and click **Accept** or **Return for rework**. The card lists the items and their acceptance criteria.
   It does not list the check commands or the limits, so ask the lead to write them in the message.
3. At the end, click **Accept** on the **Completion · waiting for you** card. Or click **Return for rework**, choose the **Item
   to return** and say what to change.

**What Parley does:**

1. Starts a Codex worker for an item, in its own clone of the repository. An item waits for the items it depends on.
2. Commits the worker's result and runs the plan's check commands on that commit, in a macOS sandbox.
3. Starts a Claude Sonnet verifier for the criteria that the plan leaves to a verifier.
4. Merges a result that passed into an integration branch, and checks again after the merge.
5. Gives a failed item a new attempt. The new worker gets the earlier results.

**What it needs:**

- The project folder is the root of a Git repository. The work starts from the last commit of the branch that is checked out
  when the lead sends the plan. Uncommitted changes are not included.
- Both Codex and Claude Code, installed and signed in. Workers are always Codex and verifiers are always Claude Sonnet,
  whatever agents you put in the room.
- Parley running and the computer awake. The time limit of an attempt is counted by the clock.

**Where it stops.** The room shows an **Execution stopped** card. It gives the reason:

| Reason | Meaning |
|---|---|
| **budget** | A limit in the plan is used up, such as attempts, repair rounds, sessions or minutes. |
| **no progress** | Two attempts in a row failed the same way. |
| **stuck** | An attempt or a verifier ran past its time limit. |
| **restart** | Parley's host restarted. |
| **confinement** | A check or a verifier cannot run in the required confinement. |
| no label | An error. The text of the card says what happened. |

Click **Continue** to go on. It does not reset the limits. After a **budget** stop, first ask the lead for a plan with higher
limits, accept it, then click **Continue**.

There is no pause button. To stop for good, click **Cancel plan…** in the plan panel. Parley stops the sessions it started and
deletes their clones. Results that are already merged stay in the integration branch.

**Where the result is.** In your repository, in the branch `parley/<workspace id>/integration/<plan id>`. Parley does not check
it out and does not merge it into your branch.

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
- **Start:** **On a timer**, **Every day**, `02:00`, **Start without me**, a workspace, **Stops after** 7 days.
- **Task:**

  ```
  Fix: the date filter drops events from the last day of the month.
  Add a test for it. In your report say which checks you ran and which you could not run.
  ```

- **You get:** a card in Review with a branch such as `agent/b-012-1`, the number of changed files and the report.

Know this before you start:

- The Mac must be awake and Parley open at 02:00, or the run happens after wake.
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

When a run in a session starts from **Run**, a schedule or a column rule in a git project, the session gets its own worktree. With
**Assign an agent** it does so only if you tick **Own worktree**.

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
| Wait before a card starts | 2 minutes (not for **Run**) |
| Starts from the board, per workspace | 6 per hour, 30 seconds apart |
| Board runs working at once, per workspace | 3 |
| Cards waiting to start, per workspace | 20, for up to 24 hours |
| Attempts for one delegated card | 3 |

The workspace's ordinary launch limits apply too. Runs spend your subscription.

What an agent can see and do:

- **Reads and reports** can read files that git tracks and the git log, as far as you ticked **Files** and **Git history**. It has
  no shell, cannot edit, and gets no other tools. Secrets committed to git are readable.
- **Works in a session** is an ordinary session of its CLI with the agent's instructions as its role. It can do what that session
  can, and asks for approvals as usual. The **Files** and **Git history** boxes do not limit it.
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
| **Save** is greyed out on a schedule | A field is missing, or **Start without me** is not ticked, or there is no workspace | Fill them in. Session modes run at most once a day. |
| Last result `skipped · …` | See [When a time is skipped](#when-a-time-is-skipped) | Usually nothing. It tries again. |
| The schedule is paused | See [When a schedule pauses](#when-a-schedule-pauses) | Read **History** or **Runs**, fix, **Resume**. |
| A reading agent cannot use your provider | **Reads and reports** needs a Claude provider | Pick one, and update Claude Code if asked. |
| The card says "Waits: …" | A board limit, or another card is starting | Wait, or finish other runs. |
| "Not started: Parley was closed or the Mac was asleep when it was due" | The countdown ran out while you were away for more than 30 minutes | **Start again** |
| "Failed: the agent asked a question" or "…asked for an approval" | **Works on its own** cannot ask | Make the task more exact, then **Start again**. |
| "the attempt ran out of its 60 minutes" | The task is too big, or the Mac slept | Split the task, keep the Mac awake. |
| You cannot drop a card on **In progress** | The project has no active rule for that column | Add a **Column rule…**. A rule pauses if you edit its agent: switch it on in **Agents → Schedules**. |
| The reviewer did not start after the first agent | An agent's report never starts the next one | Click **Start <agent>** on the card. |
