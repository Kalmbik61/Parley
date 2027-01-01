# Changelog

All notable changes to Parley are documented in this file.

<!-- The notes of a release are the body of its `## X.Y.Z` section: the Release workflow publishes them as the release description (scripts/release/prepare-release.mjs). Keep one such heading per version. -->

## Unreleased

### Added

- **Hand parts of a session plan to other sessions.** An agent in a session you started can give
  plan steps a task, the steps they wait for and a suggested agent. The panel shows where each step
  stands: waiting for other steps, ready, in progress, waiting for your answer, handed in and being
  checked, done, failed or stopped.
- **Launch a step from the plan.** Pick the agent, model and effort, choose whether it gets its own
  copy of the project, adjust the task and start it. A step that still waits for other steps cannot
  be launched, and a failed or stopped one can be launched again. From the step you can open its
  session, also after it has finished and closed, or stop it. What you typed in the launch form
  stays there while you look elsewhere in the window.
- **Let the agent run the plan.** By default the agent shows you the plan and waits for you. If you
  ask it to carry the work through on its own, it starts the steps that are ready itself, and they
  appear in the panel like the ones you launch. It commits each step it accepts locally and never
  pushes; you can ask it not to commit.

### Changed

- **The session plan now sits beside its chat.** A button in the chat toolbar shows the progress of
  the plan and opens a panel with its steps next to the conversation; in a narrow window the panel
  covers the chat and **Back to chat** closes it. From a room, the plan chip, the plan line and the
  **Plan** button of a participant open that session with the panel. Each session remembers whether
  its panel is open and how wide it is.

### Removed

- **The Subagents tab no longer shows the session plan.** It lists only subagents.

## 0.50.0

### Changed

- **All tasks are in Flow at once.** Parley moves every project's tasks into its database by itself: when the host starts, when a workspace is created, before a session of the project starts and when the Flow tab opens. While something holds a project, such as a running session or a broken card, Flow names it and tries again by itself
- **The Inbox is a project in Flow.** Pick it in the project filter; tasks can be moved between it and other projects from the task panel
- **The rule for agent suggestions is in Flow settings**

### Removed

- **The old board and the manual move are gone.** There is no "Move tasks into Parley", no move back to files and no choice of a backlog file
- **"New session…" and "New room…" on a card are gone.** To start an agent on a task use "Assign"; a card can still be sent to a running session or room
- **"Open file" for the backlog is gone**
- **`backlog.md` stays on disk but is no longer updated.** After the move Parley does not read it as the current list; older builds cannot write to the tasks of a moved project

## 0.49.2

### Fixed

- **A folder with tens of thousands of changed files no longer disconnects the window.** Changes lists the first 5000 files and shows how many are left out. Before, an untracked package store or a similar folder made the answer larger than the 8 MiB limit, and the window lost the host until you restarted it
- **One answer that is too large fails alone.** The host replaces it with an error for that request, keeps the connection and writes the method and the size to its log

## 0.49.1

Version 0.49.0 was not published: everything prepared for it is in this release.

### Removed

- **Autonomous mode is gone.** A team on a task in Flow takes its place. No new room, plan or recipe can use the mode; a project recipe that names it is shown with the reason and its file is left as it is
- **Old Autonomous rooms are read-only.** The feed, plan, attempts and report stay. You can continue such a room as Lightweight, archive it or delete it. Unread letters from such a room do not start or wake any agent
- **Close an unfinished plan yourself after the update.** It stays stopped until you press "Close plan" in the room, in an archived workspace too; the room cannot be archived, deleted or continued before that. A finished plan can no longer be accepted. The branch with the work stays in your project
- **What a team in Flow does not have:** checks that Parley itself runs in a sandbox on frozen inputs (the Tester does this work), a budget of attempts and minutes, and amendments to an accepted plan

### Added

- **Agents set up agents, schedules and vendors when you ask.** An agent can create, change or delete them, or run an agent once, from a session. Every change shows in Agents with who made it and the request, and you can undo it; a started run cannot be undone. What Parley cannot confirm you asked for, and anything that needs full access or would send a saved key to a new address, waits for your decision. Keys and sign-in are still entered only by you.
- **An agent has a model.** Choose it in the agent itself next to the vendor, and override it in a schedule, in "Run now" or when you put the agent on a card; an empty field means the agent's model. The list of models is a hint: you can type your own ID. Changing only the model does not pause the agent's schedules.
- **An agent can have a role in Flow.** Architect, Product, Builder, Tester, Reviewer or Analyst, set in the agent form and shown on its card. It is a hint for the Orchestrator when it picks the team, not a limit. Changing only the role does not pause the agent's schedules.
- **A session can propose a whole agent.** The proposal names the vendor, model, permissions and schedule, and the card shows the first run. Accept creates the agent and its schedule together or neither; full access for a schedule stays your own tick. You can also edit the proposal, decline it or return it to its author with a note.
- **Scheduled agents in the workspace card.** The card lists the schedules of that workspace with the agent, vendor and model, the next run and the last result, and adds a new one. A row opens the session of the last run or the history. Sessions started by a schedule no longer stand in the common session list.
- **Tasks can live in Parley's database.** "Move tasks into Parley" in the project menu checks the project first, stops nothing by itself and shows what holds the move; "Move tasks back to files" writes the files again. Until you move a project, its tasks stay in Markdown with the previous board. Agents keep using the same task tools.
- **Flow tab.** The Board is now called Flow. A project whose tasks are in Parley shows them as a board or a table with Backlog, In progress, Review and Done, with filters, display settings, drag and drop, bulk changes and moving cards from the keyboard. You accept a result or return it with a note.
- **Task panel.** A task in Parley has a panel with its properties, subtasks, links, documents, labels and history.
- **New task for stored projects.** Describe what needs doing, attach files, paste a screenshot or dictate, then leave the card in Backlog or give it to one agent that starts at once.
- **A team on a task.** In "New task" pick "A team". It first shows how it understood the task: what has to be true at the end and which agent builds, tests and reviews. Nothing runs until you press Start, and you can change the criteria and the agents before that. The work happens in a separate copy on its own branch. The task panel shows the stages, the agents' questions and why the team stopped, with the way to go on. You accept the result or return it with a note; accepting publishes nothing, so you open the pull request yourself. The team's Workspaces stay out of the sidebar, while permission requests still reach you.
- **Overview in Flow.** Numbers for the project (in progress, stuck, in review, done in 7 days, accepted first time), "Waiting for you" with answers, Start, Accept and Return right in the list and a snooze until tomorrow, what changed since you last looked, the current cycle, tasks added and done by week, and tokens spent by each agent in the last 7 days. A number marked "unknown" or "at least" means the agent's logs do not report all tokens.
- **Goals and cycles.** A goal says why tasks exist and how you will know it worked; only you mark it reached. A cycle is what you want done by a date, one at a time; finishing it asks where every unfinished task goes. Set the goal and the cycle of a task in its menu, its panel, in bulk or in "New task", see them as table columns, split the board into rows by either and filter by the current cycle.
- **Flow settings.** Choose per project after how many days without work a task counts as stuck, who leads the team's flow, which vendor and model the Orchestrator uses, which vendors a team may take agents from and whether the team waits for Start. These apply to new tasks only.
- **With a team.** A button on the Flow board shows only the tasks a team is working on or has done, all of them or by kind of work, with their number.
- **Plan, parts and report.** For a large task the team may add an architect's plan, a split into parts and a report that becomes the result you read. Parts that do not depend on each other are built at the same time and merged. "Approve the plan before the work" in Flow settings, off by default, makes the team ask you about the plan first. "Discuss before the plan", also off by default, has two or three agents discuss each change first; the plan is written from their findings, and you see both when you approve it.
- **Only find out.** Choose "Only find out" for a task and the agents discuss the question and hand in findings without changing the project: what they advise, where they disagree and what they could not find out. "Implement…" gives the findings to a team that proposes a change in the same task, or you close the task.
- **The full view of a team task.** "Open in full" shows the pipeline with its returns, who does what, what each stage got and handed in for every round, the helpers the vendor reports for the current round and the log.
- **Change a running team.** Change the agent of a stage, add a criterion or continue a stopped team from where it stopped. Only stages that have not started change; in work split into parts, the new agent takes over one part and those not started.
- **Undo an acceptance.** After Accept you have eight seconds to take it back.
- **Give a task to a team from a session.** Ask an agent and it hands the task to a team with `give_to_team`; starting and accepting stay yours. It can also tell you how far the team is. When Parley cannot confirm that you asked, only a suggestion is left in the backlog.
- **Why a team waits.** A provider's usage limit is shown as a limit, with what the provider said and whether the reset time is known. An agent that has not begun its turn within a minute, for example on a folder trust or sign-in question, asks you to open its session.
- **Stop a running shell command from the chat.** The list behind the "N shell" chip has a stop button for each command. It ends the command together with everything it started

### Changed

- **Runs and Schedules use a wide window.** Runs keeps a narrow list with the selected run beside it; Schedules groups the schedules by workspace with the next runs beside them. In a narrow window the details open on a click. Agents are named with their vendor and model in words.
- **A new agent is created from the form.** "Describe it" and its built-in terminal are gone; ready examples are the "Start from" chips in the form.
- **The CLI version no longer decides whether a session starts.** GLM, Qwen Code, OpenCode, Grok Build, providers with their own address and extra Claude accounts start on any version of their CLI, including one Parley cannot read. A CLI that rejects a flag or does not start shows its own answer. Features that only show more, such as Chat, still need their versions.
- **Kimi 2.10 project trust.** Parley recognises the CLI's new question about trusting the project folder.
- **Agents no longer check the CLI version.** A new agent starts as an ordinary session. Read-only runs and separate copies rely on what confines them (the start event of a Claude run, the Parley sandbox for the others), not on a version number. Claude on a subscription works in a separate copy only with a connected agent token, inside the Parley sandbox: run `claude setup-token` once and paste the token in Settings → Providers → Claude, or use an ordinary session. A schedule that cannot start for this reason pauses, and its history names the reason.
- **The room message field looks like the chat one.** Attach and microphone are on the left, Send is on the right and is off while there is nothing to send

### Fixed

- The board keeps updating by itself when an agent writes a card while the board is being read. Before, Parley could take this for a failure and stop live updates of that project until you pressed Refresh.
- On macOS, a card written at the moment Parley starts watching another folder shows up on the board about a second later. Before, it could stay hidden until the next change.
- **Closed sessions give their terminal back.** On macOS every session, sign-in or team stage that Parley started kept one terminal busy until Parley quit. The whole Mac has 511 of them, so after several days of work neither a new session nor the Terminal app could open. Parley now frees it at once.
- **Finished subagents no longer show as running.** Parley missed the end of a Claude Code subagent that finished in the middle of a turn, was stopped, was interrupted, or died with its session
- **The plan of a session that is not working no longer spins.** If a finished session left steps open, the panel says that they were not marked done
- **The "N shell" chip counts commands that run now.** Claude Code's own background git helpers are no longer counted, and one command counts as one, however many processes it starts

## 0.48.0

### Added

- **Agents answer HTTP basic auth.** `browser_auth` gives a username and password to the request a page in the built-in browser is waiting on, including one from a frame of another site or from a proxy, and says whether they were accepted. The note about a waiting page now names the host that asks and says when the last pair was refused. The password is not part of the answer or of the host log, and the chat shows the call with the password hidden; the agent CLI's own log keeps the call as sent.
- **Share a session by a link.** Press Share in any ordinary session that is not closed. Choose how long the link lives, how many people can join (1 by default, up to 16), whether they can write or only watch, and whether they see the earlier conversation. People enter with a name without waiting for you and see the messages, the agent's answers and the names of the tools it runs, without their input or results. A person who can write drives the agent in the session's own permission mode, so they reach your files, keys, `git push` and the sites you are signed in to in Parley's browser through it; permission cards go only to you. You can see who has joined, change their rights, remove them, replace the link or close access, and Parley keeps the Mac from going to sleep by itself while a link lives.
- **Shared browser over a session link.** Turn on **Shared browser** in the Share window (off by default, under **Advanced** or on a live link) and the people who can write see the session's browser panel and drive it. They see only the tabs opened after you turn it on: your earlier tabs are set aside and come back when you turn it off or the link ends, and tabs opened in between are closed. The panel runs in a temporary profile without your sign-ins, though whatever you sign in to there is open to the guest too. The agent keeps using its browser. Guests reach public sites and the addresses you or the agent opened after the switch, including a local dev server. HTTP Basic sign-in, downloads, client certificates and site permissions do not work in the shared panel.
- **Annotate inside frames.** Annotate (✎) now works inside a page's frames: from the same site, `srcdoc`, another site, and frames nested in them. A click or a drag inside a frame places a mark and does not reach the frame's page, the frame still scrolls, Esc leaves the mode from a focused frame, and "Add to chat" shows the numbers inside frames. A mark on an element of a frame carries the same details as one on the page, plus a `Frame:` line with the frame's address without its query and fragment. Up to 20 frames, three levels deep; Select (⌖) does not work inside frames yet.

### Changed

- **Guest sessions give way to the link.** New guest sessions cannot be created. A started one where a trusted guest worked right in your folder becomes an ordinary session, and the tabs left in its browser panel are closed; every other one keeps its history and Finish, and its invitations are revoked. Update your Relay together with the app: session links use guest protocol 2, a mismatched pair refuses guests and the Share window says when the Relay is too old. Phones keep working.

## 0.47.0

### Added

- **Ordinary session for a trusted guest.** When starting a guest session, choose "ordinary session (I trust the guest)": any vendor, all Parley tools, no sandbox and no permission prompts, in a copy or right here. The read-only role is still enforced, and the launch window states what the guest can reach. Grok is not offered for it on Windows.
- **Re-share and several guests.** A guest link ends by itself, and the round ends only on Finish or "Close access for everyone". You can create a new link in an open round, Reopen a round closed under the old rules, clear a stuck delivery and use Restart agent for a trusted guest. One shared chat takes up to 8 links with unique names; each guest is revoked on their own and has their own presence, and the guest client tells their own messages apart once the Relay serves the new guest page.

### Changed

- "Revoke" now removes a single guest; the previous behaviour is "Close access for everyone". An expired link no longer closes the round.

### Fixed

- Auto-sleep no longer puts guest sessions to sleep.
- A Claude guest session starts when Claude Code keeps its sign-in only in the macOS keychain, as it does by default on a Mac. Before, the guest asked for a credentials file or a `claude setup-token` token. The guest still receives only the access token.
- Ending or narrowing a guest's access to sites in the browser no longer hangs while a page keeps a `ws://` connection open.
- A client that drops its connection in the middle of a WebSocket request to the sandbox proxy no longer causes an uncaught error in the Host.

## 0.46.0

### Added

- A guest session can work right in the session folder without a copy. The owner picks "In a copy" or "Right here, without a copy" when starting it, and here mode also works in folders that are not Git repositories.

### Changed

- Guest sessions accept Claude Code 2.1.347 or newer instead of a fixed list of versions.

## 0.45.1

### Fixed

- **Parley starts again after the update to 0.45.0.** On launch, 0.45.0 stopped with "A JavaScript error occurred in the main process" and `Cannot find package '@parley/host'`, so the window never opened. If you installed 0.45.0, the app cannot update itself: download this version from GitHub Releases and replace Parley in Applications. Your works, sessions and settings are not affected.

## 0.45.0

### Added

- **Guest sessions.** Invite one person to a session with a chosen agent, role and prompt. Preparation stays private. Messages after entry are shared. During a shared reply, both sides can see an in-progress preview of confirmed fragments; only the final reply is kept in history. The guest session's browser panel has its own temporary profile on the owner's Mac and is shared with the guest: both see the same tabs, so the guest can show a website problem, review selected screenshots and diagnostics, and ask for a fix within the agent's permissions. The guest marks the page with the same Select and Annotate as you do: their pins have their own colour, stay on their elements and do not replace yours. Console and Network are the same panel as yours, showing only what was recorded after they chose Record, without cookies, authorization headers or query strings. From the moment the guest first connects until their access ends (revoked, expired or finished), the whole profile, including your own clicks, reaches only the invitation's addresses, the addresses you typed or opened in a new tab, and public sites if you allowed them. Pages with a direct connection that would escape this limit (a WebSocket, a shared or service worker, WebRTC) are reloaded once, when the cage goes up; the guest disconnecting and reconnecting reloads nothing. The owner can revoke access and collect edits in one local branch. The live website stays unchanged until you deploy the fix. Requests use the owner's provider account and its usage limits or charges. No phone pairing is needed.
- **Optional guest page on your Relay.** Keep guest access off, serve the bundled client on Relay, or choose your own trusted HTTPS client origin. Manual installations default to off. Wizard updates preserve the existing choice unless you change it. Health headers report guest mode and protocol compatibility. Disabling guests keeps phone pairs and routes. Trust the page operator because its code handles the invitation, browser key and decrypted content. External deployment, real-account SSO/2FA, Safari/Firefox and physical phones remain unverified. See the [Relay instructions](packages/relay/README.md#guest-page-modes-unreleased).
- **Reading agents run on Codex, Qwen Code and Kimi Code too.** On macOS, an agent in the **Reads and reports** mode can now use Codex 0.177.1, Kimi Code 2.8.1 or Qwen Code 0.29.6 or newer with your subscription sign-in in that CLI. Parley runs the CLI in its own sandbox: the agent reads the project only through the Files and Git history tools you ticked, the CLI cannot read your home folder apart from developer tools and the run's own files, and it reaches only the provider's addresses. Codex and Kimi Code have no turn limit, so the 10-minute limit of a run stops them.
- **Custom providers can send tool descriptions up front.** If agents on your own address find Parley tools but call them with missing arguments, turn on **Send tool descriptions up front** in that provider's settings. Every request gets larger; the setting applies to new and restarted sessions. With it on, Parley also holds the first reply for up to 5 seconds while its tools connect.

### Changed

- **Choose MCP servers from connected providers.** Copy or move selected servers from the settings footer, see the result, and manage connections in a simpler list. The same server from multiple providers now has one entry in Parley. Set the sampling provider only through `mcpSamplingProvider` in the config file; Claude Code is the default.
- **Saving a timer authorizes automatic starts.** Parley runs it at the scheduled time while the app is open.
- **Set the frequency in any agent mode.** Choose an interval from 15 minutes to 7 days, including every 30 minutes or every hour, or use a calendar schedule. The form previews upcoming starts and lets you choose a 7- or 30-day period. If the previous run is still active, Parley skips that slot and shows the reason in Schedules.
- **Run a saved schedule on demand.** Click **Run now** to reuse its task, project, provider, and model. The next scheduled time stays the same. If an agent has several timers, its **Run** button lets you choose one.
- **See what needs attention in Runs.** Runs that need you appear first, followed by active and queued runs and recent outcomes. Open a run to see its full task, status, and any available report.
- **Find agent sessions in the sidebar.** The **Agents** group brings together the workspace's agent sessions, including closed ones. **Open session** in Runs selects the matching session there.
- **Run session timers with your permissions.** A **Works in a session** timer can run shell commands, use the network, and read or edit files with your permissions without waiting for approval. This also applies to **Run now**. Older session timers stay paused until you edit and save them again. Trust the project folder if your provider requires it. Explicit denials and read-only roles still apply. If a question or approval request reaches Parley, it stops the run and shows the reason in **Runs**.
- **Recognize providers by their icons.** Agent cards, Runs, and Schedules use the sidebar's provider icons. Hover over an icon or focus it with Tab to see the provider name. Model names still appear as text.
- **Read the agent's submission before deciding on a Review card.** The card previews the report. Open **View result** to read the full report and artifact paths and load available file changes before you **Accept** or **Return** the card.

### Fixed

- **Lean sessions of Codex, Qwen Code, OpenCode and Kimi Code no longer connect MCP servers from your personal settings.** In a lean session, only the Parley server stays connected; with Grok Build, servers from its `config.toml` still connect and Parley writes about them in the log.
- **An agent can be saved without a description.** Saving a new agent, a saved one or a proposed one with **Description (optional)** left empty showed a raw validation error; Parley now takes the first line of the instructions.

## 0.44.1

### Changed

- **Describing an agent in words creates it.** After **Write the agent**, a small terminal of the session that writes it opens under the form, and you can answer its questions there. You can leave the tab: the list shows a **Writing an agent…** card. When the session reports done, the agent is saved and appears in the list and the session closes; before, a proposal opened in the form for you to check, and Parley stopped waiting after 10 minutes. Pick the mode of the new agent next to the provider.

### Fixed

- **Workspaces load again after the update to 0.44.0 when the database had no agent tables.** On some installs the tables for agent runs and schedules were missing from `parley.db`. The update then stopped halfway, the window showed "Workspace updates are unavailable", and no work could be opened. Parley now creates the missing tables during the update; works and messages are not affected.

## 0.44.0

### Added

- **The Agents tab is a gallery of cards.** Agents show as cards you can filter (All, On schedule) and search. Creating an agent starts from a screen with ready-made examples you can use as a base or skip for a blank agent. The form asks for a name, description, instructions, a mode, a colour and a provider, and what the agent may read; under Advanced it shows the stored file path; the file name comes from the agent's name in Latin letters, so a Russian name for "code reviewer" is saved as `revyuer-koda.md`.
- **Agents can propose an agent for you.** Any session can propose an agent of yours with the new propose_agent tool — ask it for one in your own words. The proposal waits in the Agents tab, where you read its instructions and choose Add, Edit & add or Dismiss; nothing is created without you. The built-in parley-agent-builder skill tells sessions how to write a narrow agent.
- **Session agents can work on board cards.** Choose Run in the Agents tab to create a card and start the agent immediately, or choose Assign an agent on an existing board card to start after a two-minute countdown. The board and card panel show which agent is assigned and how the run is progressing. Choose Open as session in the Agents tab to open the new-session dialog with the agent's role and provider already selected.
- **Calendar schedules and board rules for agents.** Schedule an agent for specific days and a local time, and preview its next three runs. Scheduled session agents create board cards in the workspace you saved with the schedule, including when you choose Run now. A column rule lets you start a session agent on a card entering In progress or Review. Moving a card to Review yourself starts the reviewer, while an agent's report leaves you a button to start it. Open History from a schedule or rule's menu to see its past runs and board dispatches.
- **Agents that work on their own and hand you a branch.** An agent in the Works on its own mode works in a separate copy of the project, made from its last commit, and edits files there without asking you. Start it with Run in the Agents tab, from a board card or with a column rule; it always works through a board card. When it reports done, Parley collects the changes of the copy into a new branch `agent/<card>-<attempt>` in your project, moves the card to Review with the branch name and the number of changed files, and removes the copy. Your working tree, index, current branch and HEAD do not change; if the branch already exists, the changes are kept under a `refs/parley/` ref instead. Any question or approval request from the agent stops it and returns the card to Backlog with the reason, as do a sign-in prompt, a usage limit and the 60-minute limit of an attempt. With a Claude subscription and no connected token the mode needs Claude Code 2.1.345 or newer, signed in through the CLI's own sign-in: API keys and tokens in the environment are not passed to it, and Parley does not limit network access beyond the CLI's own sandbox. Other providers run in Parley's sandbox, described below.
- **Codex, Kimi, Qwen and Claude with another address can work on their own too.** On macOS, Works on its own is now also available for Codex 0.177.1, Kimi Code 2.8.1 and Qwen Code 0.29.6 or newer, and for GLM and your own Claude-compatible providers with Claude Code 2.1.345 or newer. Parley runs the whole CLI in its own sandbox: the agent writes only to its copy of the project and a temporary folder of the run, cannot read your home folder apart from developer tools and the run's own files, and reaches only the provider's addresses, so it cannot download packages. When a run ends, Parley stops the processes the agent left behind, and it does not create the branch if it finds the run's sign-in or key in the changes. Codex needs a ChatGPT sign-in kept in a file; Kimi and Qwen need their own subscription sign-in. Kimi and Qwen do the whole task in one turn, so you cannot add to it or nudge the agent after the start; the forms say so.
- **Claude agents can run in the Parley sandbox with their own token.** In Settings → Providers → Claude, run the `claude setup-token` command shown there in your terminal and paste the token. Agents that work on their own then start in the Parley sandbox and cannot reach your usual Claude sign-in or the keychain. Without a token they run as before, and your own Claude sessions never get it. The token works for one year and gives access to your Claude subscription. Remove deletes it from Parley only; revoke it in your account settings on claude.ai.
- **Forms say why an agent cannot work on its own.** After Parley starts on a new version of macOS, it checks its sandbox. Until the check ends, the forms say it is still running and then update by themselves; if the check fails, these providers stay unavailable for Works on its own, with the reason. A Claude subscription depends on this check only while a token is connected.
- **A board card shows why its run failed.** When a session does not start, stops on a usage limit, or its changes cannot be collected, the card gives the reason in the language of the window, with the CLI's own error line as it was printed. Long reasons are shortened on the card; hover over it or open the card to read the rest.
- **search_history finds earlier sessions by label and task.** It used to search only a session's report, so a session without one could not be found; closed sessions are included, and each session hit says its state.
- **The app menu has a "Let agents use the browser" checkbox.** It sits in the Parley menu and is the same switch as the one in Settings → Browser, so you can use it while the main window is closed. Turning it off stops the browser operations agents are running right away.
- **A guide to agents that start on their own.** It covers the modes, schedules, board pipelines and room recipes, their limits, and what to check when an agent did not start: [agents that start on their own](https://github.com/Kalmbik61/Parley/blob/master/guides/automatic-agents.md).

### Changed

- **Agents are asked to write the least code that does the job.** The built-in minimal-development skill now says to ask first whether a thing needs to exist, to prefer deleting over adding, to search every caller before changing a function, and to comment only why. The Executor role reads it before editing code, and the Planner role plans the smallest scope that meets every requirement.
- **Codex sessions get the full Parley tool set.** They now have `search_history`, `remember` and `memory_read` like other agents; the shorter tool profile is gone.
- **A browser operation stops when nobody is waiting for its answer.** If the agent's request is dropped or runs out of time, Parley now cancels the operation; before, the window carried it through on the page.
- **Agents use the built-in browser on their own.** An agent can open, read and drive the pages of its browser panel while you are in another session, while the main window is closed or minimised, and while the screen is locked. The panel shows the agent's page live when you open it, and you can use the page there yourself. Panel pages survive a restart of Parley. A page an agent opened that nobody has used or looked at for 10 minutes is unloaded to free memory and processor time, and it loads again when the agent or you return to it; whatever was typed into it and its scroll position are lost. In the panel, a page's native drop-down lists and date pickers do not open yet; browser tabs are not affected. The browser skill and the tool answers now tell agents that pages work in the background, so they no longer ask you to open the panel for ordinary work.

### Fixed

- **Codex questions can be answered from Chat and Telegram again.** Codex 0.174 draws lines around its input box, and Parley no longer mistakes that screen for one without a question, so the answer is typed into the question instead of failing with "The agent is not ready for the answer yet — try again". When you send Codex an ordinary message instead of answering, Codex drops its open questions; their cards now close as answered in the terminal instead of waiting until the end of the turn.
- **A server copied into the MCP registry stays available in the provider's tool search.** Parley no longer starts Claude with `--strict-mcp-config`, and no longer disables the same server in Codex, Qwen or OpenCode, when the registry has a matching entry. Tool schemas are still not loaded at the start of a session: the provider's tool search loads one tool, and a server that exists only in the registry is found with `mcp_find` and called with `mcp_call`.
- **A session's brief names only the sessions it works with.** Colleagues used to list every session in the work, starting with the oldest closed ones. It now lists the session that created it, the sessions it created, its swarm, the owner of a room it leads, and its rooms with their members.
- **Resuming a session no longer reports a changed brief when only unrelated sessions changed; a real change names the changed sections.** The notice now says, for example, "Colleagues, Recent decisions changed". After the update, a resumed session may get it once because the brief's format changed.
- **get_map starts with your own work.** Sessions come as you, your circle, other open sessions, then closed ones, newest first in each group; live rooms and plans come before archived and finished ones.
- **The built-in browser no longer crashes Parley on an address it does not allow.** When a tab or an agent's page was sent to such an address, for example one with an unregistered scheme, stopping the navigation could take down the whole app.

## 0.43.0

### Added

- **Agents can start recipes.** A session you started yourself — without a role, with your own role, or as a lead, planner or architect — can start a room recipe with the new start_recipe tool when you ask it to use "the Parley workflow". Only recipes where you accept a plan before work starts (checklist, verified and autonomous) can be started this way; others, such as the built-in Review, you start from the New session or room dialog. Parley creates the recipe's sessions and room, the session that asked becomes the room's owner, and the lead proposes a room plan for you to accept. The room header shows who started it. Sessions created by other agents, by a recipe, a swarm, the engine or the assistant cannot start recipes. Limits: three recipe starts per workspace per hour and the usual session and launch limits. Asking again with the same recipe and goal returns the same room.
- **MCP server registry.** Parley sessions can discover and call registered MCP tools, read resources, and fetch prompts. Tool policies support allow lists and per-call approval. Servers can request human input and, with a supported Claude-like provider, request a text reply without access to the session context.
- **Provider MCP config migration.** Host methods can copy a server into Parley, move it out of the provider config after making a backup, or restore the provider config from that backup. The Parley skill and `read_guide` topic `mcp` explain how the registry works.
- **Your own agents.** The new Agents tab in the left sidebar lists the agents saved as files in your Parley folder and any file that could not be read, with the reason. Create an agent in a form with a name, description, tools and instructions, then edit it, replace a file with the same name, or delete it after a confirmation.
- **Your agents as session roles.** In the New session or room dialog, the Role list now includes your own agents. Pick one as the role of a session on the provider you choose: it does not change that provider, and the agent's instructions are passed to the session when it starts. A work that has a session started with one of your agents as its role cannot be read by an older version of Parley.
- **Run an agent now.** Press Run now on an agent, pick a project, a provider and a task, and the agent works through it without anyone at a terminal. The Agents tab lists the runs with their state (queued, running, done, failed), the agent's own summary and the tool calls it made. One run goes at a time, with one manual run per agent, and you can cancel a run that is waiting or going. An unattended run can use only the tools its agent was given (read files, git history) plus finish, with no built-in tools, and it is stopped at a time limit. Runs are available for Claude Code 2.1.337 or newer.
- **Agents on a schedule.** Under On schedule in the Agents tab, pick an agent, a project, a provider and a task, and set how often it runs, from every 15 minutes to every 7 days. The first run comes one interval after you save, and a schedule runs only while Parley is open. Runs appear in the Runs list like any other, each stopped at 10 minutes. Limits: a schedule never has two runs at once, and a turn that finds the previous run still going is skipped and recorded; all unattended runs together may use 180 minutes in any 24 hours, counting the time already promised to runs that are waiting or under way, and a schedule that finds the allowance spent skips its turn; you can keep at most 20 schedules; a schedule stops after 7 days, and Resume starts a new 7-day period. A schedule pauses itself after 3 failed runs with no successful run in between (a provider's usage-limit refusal counts as a failed run; cancelled and skipped runs do not reset the count), when its agent file changed after you saved it (Resume accepts the new file), when its agent file is missing or invalid, and when the agent asks for your attention. When something outside an agent's tools runs, in a scheduled run or in a Run now run, every schedule on that CLI is paused and their waiting and running runs are cancelled. A pause that needs you shows as a number beside Agents in the sidebar and as a line in the status bar. Pause, Resume, Edit and Delete are in each row. Pause, Edit and Delete cancel a run of the schedule that is still waiting; a run already under way finishes unless you cancel it (Cancel run in the row). Past runs stay in the list after a schedule is deleted.
- **Delegate board cards.** Board cards can be delegated to a role: Parley starts the session after a two-minute delay, tracks it, and returns the card with a reason if the session is closed before handing it in.
- **Delegate to a recipe.** Board cards can also be delegated to a recipe: Parley starts the room after the same delay, and the room's plan still waits for your acceptance.
- **Workspaces in the sidebar group their works visibly.** A line in the workspace colour runs down from its dot, and the workspace's works and its "N archived" link sit on that line, so it is clear which works belong to which workspace without hovering.

### Changed

- **The right-sidebar Agents tab is now called Subagents.** It still shows the subagents of the open session; the name Agents now belongs to your own agents in the left sidebar.

### Fixed

- **Telegram buttons work for Qwen and Kimi.** Permission cards show one button per choice the agent offers, and the choice you press reaches the agent. Questions with an answer field pass the selected value. Cards Telegram cannot answer (free text, multiple choice, plan review) arrive without buttons and say to answer at the Mac. Kimi's own-answer option stays in the terminal. Grok cards, when there are any, get the same buttons.
- **Telegram tells you when an answer is sent but not yet confirmed.** For agents that confirm later, such as Codex, the bot replies "Answer sent. Waiting for the agent to confirm." instead of "not ready", and the card closes once the agent confirms.
- **Qwen custom answers can be completed from Chat.** If the answer text was typed but Enter did not go out, the card stays open and the next send finishes it instead of closing as answered in the terminal. If you type in the terminal yourself, the card closes as before. The host also waits longer for the typed text to appear.
- **Kimi question and approval cards no longer go stale.** Typing in the Terminal or resizing the window used to make every later answer from Chat fail; answers are now accepted again as long as the same menu is on screen.
- **You can remove a Chat message that is waiting for the agent.** A message the agent cannot take because it is busy or showing a dialog used to show "Sending…" with no way out. It now reads "Waiting for the agent" with a remove button.
- **Grok Chat and Terminal work again, as two views of one native Grok process.** xAI disabled leader mode remotely, so Parley now runs the Grok terminal UI alone and reads the conversation from the journal Grok writes to disk. A turn typed in either view appears in both, and switching views does not restart Grok. From Chat you can send a message, stop a running turn, answer a question with one choice, allow or deny a command or an MCP tool call, and approve a plan. Free-text answers, several questions at once, plan feedback, folder trust and any menu Parley does not recognize stay in Terminal, where Chat shows a waiting notice. Mail to a free session is typed into the terminal. The team rules, memory and role of a session reach Grok through `--rules` on every launch and resume.

## 0.42.0

### Added

- **Previous conversations stay visible in Chat.** After switching providers or starting a new Codex conversation with `/new`, scroll up to revisit earlier messages, replies and steps. Each conversation shows its provider and model when known. Expand older conversations or load earlier messages on demand. ([#288](https://github.com/Kalmbik61/Parley/pull/288))

### Fixed

- **Chat follows the active conversation.** Messages stay alongside their own steps and replies after a provider switch. A native Codex `/new` starts a fresh model context even while the previous conversation remains visible for reading. ([#288](https://github.com/Kalmbik61/Parley/pull/288))

## 0.41.1

### Fixed

- **Codex context compaction stays visible in Chat.** Manual and automatic compaction show a live status above the Chat composer. ([#286](https://github.com/Kalmbik61/Parley/pull/286))
- **Kimi cache expiry choices are available from Chat.** When cached context expires, choose Compact and continue, Start a new session, Continue as-is, or Don't ask me again. ([#286](https://github.com/Kalmbik61/Parley/pull/286))

## 0.41.0

### Added

- **Track CLI installs in the background.** A status-bar indicator lists each provider and its installation stage, including multiple installs at once. Installs continue when you close Settings. Reopen a provider to see its progress or result. ([#283](https://github.com/Kalmbik61/Parley/pull/283))
- **Native sign-in from Settings.** Open CLI sign-in for Claude Code, Codex, Qwen Code, and OpenCode in Settings → Providers. These four join Kimi Code and Grok Build. Login creates no work session. Parley reports unverified account status when the CLI cannot confirm it. ([#283](https://github.com/Kalmbik61/Parley/pull/283))

### Changed

- **Grok Chat and Terminal share one running conversation on macOS.** Switching views keeps the same Grok process, and turns sent from Terminal also appear in Chat. Chat supports permission requests and shows file edits as diffs. Requires the official Grok Build CLI 1.0.97 or newer. ([#284](https://github.com/Kalmbik61/Parley/pull/284))

## 0.40.0

### Added

- **Grok Build through your subscription.** Sign in with the official Grok Build CLI from Settings → Providers. In Chat, you can answer questions, approve or deny tool requests, and review plans and room decisions. On macOS, open the same conversation in Terminal. To return, exit Grok and select Resume in Chat. ([#280](https://github.com/Kalmbik61/Parley/pull/280))
- **Discussion rooms.** Agents discuss your task and the lead posts a plain-text summary without a decision card. Work starts only after your later direct instruction in the room. The former Free mode is now labelled Lightweight and keeps its decision card. ([#281](https://github.com/Kalmbik61/Parley/pull/281))
- **Bulk actions in the sidebar.** Ctrl/Cmd+click selects individual sessions or rooms. Shift+click selects a range. You can put sessions to sleep, close them, or archive rooms with one confirmation. A summary shows which actions succeeded or failed. ([#281](https://github.com/Kalmbik61/Parley/pull/281))
- **Agents can archive their own rooms.** The agent that created a room can use `archive_room` while it still owns the room. Active plans and pending decisions block archiving. Participants keep running, and only you can reopen the room. ([#281](https://github.com/Kalmbik61/Parley/pull/281))

### Fixed

- **Codex question answers need only one submission.** When Codex is slow to accept or confirm an answer, Chat shows "Waiting for Codex to confirm" and prevents duplicate submissions until the answer is confirmed. ([#278](https://github.com/Kalmbik61/Parley/pull/278))

## 0.39.11

### Fixed

- **Provider errors name the environment variable that hides the CLI.** When a provider's binary override (`PARLEY_<CMD>_BIN`, or the legacy variable it replaces) is set but does not point to an executable file, the "not found" error, the provider readiness refusal and the installer result now name the variable and its value and say to unset it or point it at the real binary — instead of blaming PATH and suggesting a reinstall in vain. ([#276](https://github.com/Kalmbik61/Parley/pull/276))

## 0.39.10

### Fixed

- **A processed Chat message no longer stays a grey queue row.** The grey "Queued / Sent to terminal" line could hang forever in non-Claude sessions even after the agent read and answered the message: confirmation demanded the feed prompt to equal the sent text verbatim, while Qwen glues mid-turn input onto text left in the field, sends empty prompt hooks, and can stop sending hooks mid-session. ([#274](https://github.com/Kalmbik61/Parley/pull/274))
  - Confirmation now recognises the send inside glued CLI receipts and inside Codex/Kimi batches (one batched record confirms every send it contains), and never confirms on a quote or a part of another message.
  - A safety net retires the grey row at the end of the turn that processed the message: it becomes an ordinary prompt bubble with Copy and Send again. A late feed prompt attaches to that bubble without a duplicate row, and the row survives view switches and host restarts.
- **Qwen Code cards in Chat answer fully.** MultiSelect picks and scoped permission rows are answered from Chat, and a question card shows even when the CLI dialog header is clipped. ([#271](https://github.com/Kalmbik61/Parley/pull/271), [#273](https://github.com/Kalmbik61/Parley/pull/273))

### Added

- **Kimi sign-in region.** Signing in to Kimi offers the choice between kimi.com and kimi.ai. ([#272](https://github.com/Kalmbik61/Parley/pull/272))

## 0.39.9

### Changed

- **Qwen Code, OpenCode, and Codex show consistent CLI status hints in Chat and Terminal.** When the CLI reports its state, both views use the same labels, such as "CLI is working" or "CLI needs input". Parley's session status and approval prompts still take precedence. ([#269](https://github.com/Kalmbik61/Parley/pull/269))

### Fixed

- **Chat picks up the first Qwen Code conversation even when Qwen creates its history directory after Parley starts.** ([#269](https://github.com/Kalmbik61/Parley/pull/269))

## 0.39.8

### Fixed

- **Kimi sessions stuck on the "unload_tools … is not declared" API error recover automatically.** Parley detects the exact failed turn, backs up the conversation wire, removes only the poisoned tool-removal announcements left by Kimi Code 2.8.1, and resumes the same conversation. Chat shows what was repaired and the backup file name; an unsafe repair is refused with a reason instead of retrying. ([#267](https://github.com/Kalmbik61/Parley/pull/267))
- **Voice dictation from the Terminal view now lands in the chat.** The toolbar microphone in a Qwen, Claude, Codex, or OpenCode terminal appends the transcript to the session chat draft and opens Chat for review and Send. Kimi keeps terminal input. Restored chat drafts place the caret at the end. ([#267](https://github.com/Kalmbik61/Parley/pull/267))

### Changed

- **The Kimi CLI no longer self-updates from Parley terminal launches**, matching the login policy, so a CLI update can no longer swap the binary mid-session. ([#267](https://github.com/Kalmbik61/Parley/pull/267))

## 0.39.7

### Fixed

- **Answer Qwen Code questions directly in Chat.** The question card appears above the message box as soon as Qwen shows the choices, even when its optional session rating is visible. Selecting a choice or typing a custom answer in the card dismisses the rating without casting a vote. ([#264](https://github.com/Kalmbik61/Parley/pull/264))

## 0.39.6

### Fixed

- **Kimi chats start and resume when an MCP server is offline.** This includes Parley's own MCP server. New sessions can deliver the first message, and available Parley tools still work on the first turn. ([#262](https://github.com/Kalmbik61/Parley/pull/262))

### Changed

- **Interface language is an explicit choice between English and Russian.** New profiles start in English. Existing profiles using the system language keep their current language when they update. ([#263](https://github.com/Kalmbik61/Parley/pull/263))

## 0.39.5

### Fixed

- **Fresh Kimi Code 2.8.0 sessions can start.** Parley previously rejected 2.8.0 as unsupported. It now recognizes the startup format and waits for the native session and Parley tools to be ready before sending the first prompt.
- **Send now steers active Codex and Kimi turns.** The action previously followed the ordinary queue path. It now uses the provider's native steering. Regular queued messages keep their existing behavior.
- **Kimi subagents appear in the Agents panel.** Parley used to skip lifecycle records that identified the subagent but did not specify a main-agent ID. Subagents now appear live, move to Finished individually, and remain visible when you reopen the conversation.
- **Kimi stays marked Working during quiet thinking.** The generic silence timeout used to mistake missing updates for a finished turn. Parley now follows the main agent's live turn state, so completion and permission requests still update the status.
- **Answer startup questions in Chat.** Codex hook review and folder trust, and folder trust for Kimi and Qwen, now appear above the message box. Pending questions stay there as the conversation scrolls. ([#259](https://github.com/Kalmbik61/Parley/pull/259))
- **Codex clears delivery indicators for batched messages.** When Codex records several sends as one transcript entry, Chat clears the corresponding pending indicators and shows the confirmed entry once. ([#260](https://github.com/Kalmbik61/Parley/pull/260))
- **Chat shows when Kimi accepts messages.** If Kimi accepts an attachment and follow-up text together, Chat clears both pending indicators and keeps the attachment with the confirmed message. ([#261](https://github.com/Kalmbik61/Parley/pull/261))

## 0.39.4

### Added

- **Russian and English interface.** In **Settings → Appearance → Interface language**, select **Russian**, **English**, or **System**, then restart Parley. The language choice also applies to the Island, Parley's Telegram bot, CLI help, and new plan exports. Agent messages and project content keep their original wording. ([#257](https://github.com/Kalmbik61/Parley/pull/257))

## 0.39.3

This patch corrects the CI expectations for the native Kimi integration. It does not change app behavior or grant remote clients access to new methods.

### Impact

- **Goal** — Keep CI’s method and source inventories in sync with the native Kimi integration.
- **Behaviour** — As in 0.39.2, Kimi Chat and Terminal share a native session without takeover. Native resume, tools, launch modes, and exact island choices are unchanged, as are Codex question forms and outgoing Chat messages.
- **Numbers** — All 165 tests in the four affected suites passed locally. The host tests confirm that remote clients cannot call either Kimi compatibility method.
- **Screens** — No UI change.
- **For the human** — No new interaction or setting compared with 0.39.2.
- **Risk** — No runtime source or remote permissions changed. Native Kimi coverage remains limited to stock Kimi Code 2.7.3 in English.
- **Cost** — No additional live-model requests for this patch. Runtime overhead was not measured.
- **Verdict** — The test inventories match the native host and keep the existing remote access boundary.

## 0.39.2

### Added

- **Kimi Chat and Terminal share one native session.** Switch between views without a takeover or restart. Resume the same conversation, pick Manual, YOLO, or Auto when launching, and use Parley tools from the first prompt in a fresh session. The island shows the native permission choices in their original wording and order. Unrecognized prompts open in Terminal. ([#256](https://github.com/Kalmbik61/Parley/pull/256))

### Fixed

- Codex asynchronous questions appear in the normal Chat form, with the original choices and free-text answers. ([#254](https://github.com/Kalmbik61/Parley/pull/254))
- Outgoing Chat messages stay visible until the session feed confirms them. They no longer disappear in the gap or show up twice. ([#255](https://github.com/Kalmbik61/Parley/pull/255))

### Impact

- **Goal** — Keep Chat and Terminal on the same Kimi conversation and keep Chat usable while the provider catches up.
- **Behaviour** — Both Kimi views use the same native process, and the island answers the current native prompt. Codex questions and outgoing Chat messages stay in Chat.
- **Numbers** — Feature acceptance recorded 3,943 passing tests and 7 skipped across five suites. One Electron end-to-end run with the production host covered all three Kimi launch modes, four island choices, and 50 Parley tools.
- **Screens** — No new capture for the release bump.
- **For the human** — Open the same Kimi conversation in Chat or Terminal. For Codex follow-up questions, answer in the Chat form.
- **Risk** — Kimi native end-to-end coverage is limited to stock Kimi Code 2.7.3 in English. Fresh tool setup creates one extra empty conversation.
- **Cost** — The end-to-end run made 7 loopback model requests and no paid requests. Runtime overhead was not measured.
- **Verdict** — The shared native flow passed stock Kimi acceptance within that scope.

## 0.39.1

### Added

- Agents load your global `PARLEY.md` rules on launch and resume. For project agents, project rules follow the global rules.
- Kimi Code: install the official standalone CLI from Settings → Providers. Parley also detects the standalone installation when the desktop's PATH does not include it.
- Kimi Code: **Sign in** opens an interactive login terminal in provider settings and refreshes the sign-in status when it closes.
- Kimi Code: choose an available model and supported effort when creating a session. Parley applies both choices before the first prompt.

### Fixed

- Kimi Code now sends Chat messages independently of an unfinished terminal draft. The draft stays available until submitted or cleared with Ctrl+C.
- Kimi Code: an unexpected process exit during startup is detected even if it happens before registration finishes, so a disconnected session no longer remains marked as running and can be started again.

## 0.39.0

### Added

- **Kimi Code as a built-in provider.** Parley runs the official `kimi` CLI (`kimi acp`) as a native session and shows it in Chat: tool requests arrive as permission cards you can grant or deny, questions as question cards you can answer, and the session settings Kimi supports can be changed in Chat while no turn is running. A disconnected session resumes with its identity and the model Kimi confirmed. Kimi must be signed in (`kimi login`); a signed-out Kimi refuses to launch and says so. Not in this version: transcript history of past turns in Chat. Verified against a separate ACP test process; a live Kimi account was not available at acceptance.
- Codex: command approvals, edit approvals and questions that Codex shows in its terminal now appear as cards with buttons in Chat, on the island, in Telegram and on the phone, in every approvals mode. Other terminal prompts are answered in the Chat panel.
- Qwen Code: questions and permission requests now open the question and permission cards in Chat, with the options of the native dialog: pick one or more options, type a custom answer, review the answers, and approve or deny the operation. A layout Parley does not recognize is answered in the in-chat terminal panel. Verified against Qwen Code 0.27.2 with the English layout.
- Chat: when an agent waits at a prompt in its terminal, the prompt is shown in Chat and you can answer it there with keys or text, without opening the terminal. Works for Codex, Claude Code, Qwen Code and OpenCode.

### Fixed

- An open Chat keeps receiving replies when its session continues on Qwen Code: the messages Qwen has already written and its next replies appear without reopening the Chat.

## 0.38.0

### Added

- Sessions: the session toolbar shows the session's branch, and the sidebar branch icons of worktree sessions that share a base branch are colored the same.
- Built-in browser, agents: the snapshot now includes the content of frames of the same site, with refs that actions can target.
- Built-in browser, agents: browser_action takes a list of up to 10 steps and can return a fresh snapshot in the same answer, so a form takes one call instead of one per field.
- Built-in browser: sites that ask for a client certificate (SSO over mTLS) now show a chooser over the tab. The choice can be saved per site; "Clear browsing data" removes the saved choices, and a site already answered in this run asks again after Parley restarts.

### Changed

- Built-in browser, agents: a click on an element covered by a banner or a dialog is refused with "covered" instead of landing on the cover, and every action says whether the page navigated, changed or stayed the same.

## 0.37.1

### Added

- **Settings → About.** A new section shows the Parley version, the build (commit, date, architecture, and `modified` when tracked files were changed), the host version, Electron, Chromium, Node and macOS versions, and the paths of the app and of Parley's data. **Check now** asks GitHub for the latest release at once, also when the automatic check is off, and says what happened: Parley is the latest version, a newer one is available, GitHub could not be reached, GitHub's rate limit was reached, or GitHub sent an unexpected answer. **Release notes** opens the release page of the running version, and **Copy info** puts these details on the clipboard with the home folder written as `~`.

### Changed

- **The update switch and the update row moved from Notifications to About.** **Check for updates automatically** and the row with **Update** now live in Settings → About; the row is shown also when the automatic check is off, so a release found by **Check now** can be installed.

## 0.37.0

### Added

- **A room state packet for Claude sessions after context compaction (experimental, off by default).** When the `roomPacket` setting is on, a Claude Code session whose context was just compacted receives a short packet built from the Parley store: its place in the room, the room's active plan with the items it owns or verifies, the proposal waiting for the human, the history of accepted decisions, room questions addressed to it that have no linked reply, and the exact names of the Parley tools it can call. The packet is at most 8 KiB and is assembled by code, with no model involved. Delivery uses a second command hook on `SessionStart`: it asks the host for the packet only when the source is a compaction, waits at most 1.5 seconds and never blocks the session. The same packet can be read at any time with `get_map {field: "packet"}`. There is no switch in the window yet: turn the setting on with `"roomPacket": true` in `config.json` or `PARLEY_ROOM_PACKET=1`. It applies to sessions started afterwards; turning it off takes effect at once. Other providers are not affected.

- **An experiment on the room state packet (off by default).** A new `roomPacketTrial` setting is an empty string, which means no experiment, or a name of lowercase letters, digits and hyphens up to 32 characters, which is the name of the running one. While `roomPacket` is on and a name is set, each new Claude session is assigned at random, with probability 1/2, to the arm `packet` or the arm `control`. Only the `packet` arm gets the bridge and the packet; `control` never gets them, not even after the experiment ends, and a session with no arm gets no packet while the experiment runs. The assignment is stored in the session record and is not shown to agents by `get_map`; every assignment is also appended to the list `trials/<name>.jsonl` in the Parley home. Deleting a session or a room that took part leaves a trace in the work map that the count needs. The script `tools/room-packet-trial.ts` counts the result from Claude Code transcripts and writes nothing to the Parley home or to the transcripts: `--status --trial <name>` shows how the experiment is going without comparing the arms, and `--final --trial <name> --cutoff <ISO time>` gives the final calculation. With the experiment off, nothing changes.

- **A room can show its plan as a board.** A Feed / Board switch in the room header opens the plan as columns of cards: Waiting, In progress, In review and Done (Verified in Verified and Autonomous plans). Each card names the item, its agent with the agent's state, what the agent is doing, what is in the way, what the item waits for and who must check it; a notice above the columns reminds you of a decision that waits for you or a stopped plan. Clicking a card opens the item with its details and a jump to the session or to the plan list in the feed. Every agent session now has its own colour ring around its icon (eight colours, derived from the session number) in the sidebar, the room header, the feed, the mention menu and on the board; a participant card shows the plan items the agent holds, and a room card on the project board shows the plan progress and who is working. The board only shows the plan: it changes nothing, and the chosen view is remembered per room tab.

## 0.36.0

### Added

- **Parley updates itself on a click.** When the toast announces a new release, **Update** downloads the archive from GitHub, checks it against the release's `SHA256SUMS.txt`, unpacks it next to the app and offers **Restart now**; the same button is in Settings → Notifications. Restarting is an ordinary quit, so it asks about unsaved files and running sessions and stops the agents, and cancelling any question keeps the old version. A small script then swaps the app and opens the new one; the old app stays next to it as `.Parley.app.old` until the new version has started once, and after a failed swap Parley starts the previous version and says why. Where Parley cannot replace itself (a disk image, a folder you cannot write to) the toast keeps **Download** and the manual steps. macOS asks for the permissions again, as after any manual update. If an update stops half way and Parley is gone, run `mv /Applications/.Parley.app.old /Applications/Parley.app`. Not in this version: no update without a click, no resume of a download, and the release is verified by its published checksum only.

- **Autonomous mode for the assistant.** A new switch in Settings → Assistant, **Autonomous mode**, is off by default. When it is on, an action you ask the assistant for on the island runs at once, without a confirmation card; the card is still recorded, and Settings → Assistant lists the **Recent actions**. Telegram and the phone still ask with a card, as before. The island shows an **Auto** badge, the progress of a multi-step plan and a **Stop** button (in the compact Live view too). The assistant now also reports the answer of a session it gave work to: by voice while Live is on, otherwise as a card on the island that is read aloud as usual. This needs a window and a host that both know the mode; with an older window the island has no badge and no Stop button, and the result is announced like any other result. The host database gets two schema migrations (15 and 16).

### Changed

- **Closed sessions and archived rooms sit in their own blocks in the sidebar.** A work card now ends with a **Closed sessions** block and an **Archived rooms** block, each under a header with a chevron and a count that opens and closes it. Closed sessions are no longer mixed into the card's tree or into the rooms: newest first, flat, and finished swarms come first. Under a block with more than 10 rows a second **Hide closed** / **Hide archived rooms** button closes it from the bottom. → and ← still open and close both blocks at once.

- **The assistant's voice prompt no longer promises a confirmation card for every action.** The lines about actions in `VOICE_PROMPT` are worded the same whether autonomous mode is on or off.

- **Continuing a session on a provider where its role cannot run no longer leaves it stuck.** A switch used to write the new provider into the session and then every launch failed with `role-permissions-unavailable` (for example a read-only Architect moved to Qwen Code). Now a built-in role the target does not accept becomes "no role", and Parley says so before it switches: the "Continue on another provider" dialog shows one sentence about the role change above the button, and an agent's `request_agent_switch` card shows the same sentence in the window, the island and Telegram (the phone shows it too). When the change lifts a read-only restriction, the switch needs that confirmation: a request without it is refused with the same sentence and nothing is changed. After a confirmed switch with a role change you get one notice instead of the dialog's own toast. A session already stuck by an earlier version is refused at launch with a message that names the provider to continue it on again. Not in this version: the phone's "Continue on another provider" sheet does not show the role change (a read-only loss is refused there with the sentence), and switching back does not restore the earlier role.

### Fixed

- **The Claude limit follows a reset inside a window.** After the vendor reset the Claude limits in the middle of a window, Parley kept showing the old, higher percentage until the window ended: in the status bar, on the provider card, in the number agents read and in the suggested switch target. It now follows the sessions that saw the new usage, and existing limit files need no cleanup.

- **A collapsed room counts the agents its expanded view shows.** The provider badges under a collapsed room counted every participant, closed ones too, so a room could show six Claude agents while expanding it listed four. Closed participants are no longer counted: the expanded room does not list them either, they are in the **Closed sessions** block of the card.

## 0.35.0

### Added

- **Delivered mail in the Chat view.** When Parley delivers messages to an agent, the recipient's Chat shows them as a mail card with the sender, kind, room and text, for Claude Code (both the delivery that arrives with the next prompt and the `check_inbox` / `wait_for` results), Codex (including calls made inside `exec`), Qwen Code and OpenCode (results returned through its `execute` tool). The cards survive closing and reopening a session and restarting Parley, because Parley keeps a journal of delivered mail per session. They need a window and a host that both know the `feed-mail` feature, so the phone and older windows look the same as before.

- **Qwen Code sessions start in `auto`.** Every new or resumed Qwen Code session starts with the approval mode `auto`; a mode you switch inside Qwen Code is not remembered, and `--yolo` is never used.

- **Qwen Code model list from the CLI.** The model picker for Qwen Code is read from `qwen --acp` (at start, every six hours and after you sign in to Qwen Code) instead of a typed id only; it falls back to the typed id when the list is not available.

- **OpenCode 2.x as a built-in provider.** Parley starts the official `opencode` CLI (2.0.0 or newer) in a terminal session attached to a private server that Parley runs for that session on 127.0.0.1, with Parley's tools, and shows it in the Chat view with its history (OpenCode 2.2.7 or newer). A sleeping session resumes the same conversation. OpenCode 1.x is never run: the card says "OpenCode 1.x found" and offers Install… for 2.x. Models come from `opencode models` (pick one when you start a session, or keep the default); read-only roles run with edit, shell, web and subagent tools denied. Settings → Providers → OpenCode shows how many providers `opencode auth list` reports as connected (sign in inside OpenCode with Connect provider, or run `opencode auth login --standalone`; the count is a hint and is never stored). Parley's tools are called from OpenCode's `execute` tool as `tools.parley.<name>()`. While a session runs, the unauthenticated `/health` and `/doc` pages of its local server answer on 127.0.0.1 (the web UI and the API description, no session data); every other route needs the session's password. OpenCode was verified against 2.2.7 with a mock model, not yet with a live model account.

### Fixed

- Cancelling the quit question (⌘Q, then Cancel) no longer cuts the window off from the host: the host connection and the workspace sync are closed only when the app really exits, and the quit question always gets the real session count. ([#226](https://github.com/Kalmbik61/Parley/pull/226))
- A swarm check is no longer skipped when it is requested just as the previous one is finishing. ([#227](https://github.com/Kalmbik61/Parley/pull/227))

## 0.34.0

Qwen Code is now a built-in provider that runs the official `qwen` CLI, and the CLIs can be installed and updated from Settings → Providers. Qwen Code was verified against qwen 0.27.2 with a mock model, not yet with a live Qwen account.

### Added

- **Qwen Code as a built-in provider.** Parley starts the official `qwen` CLI (0.27.2 or newer) in a terminal session with Parley's tools, and shows it in the Chat view with its history. A sleeping session resumes the same conversation. Settings → Providers → Qwen Code shows a sign-in hint (sign in inside `qwen` with `/auth`; the hint is not a check) and has Install… and Update. Built-in roles run on Qwen Code except the read-only ones. Not in this version: several accounts, keys held by Parley, usage limits, autonomous rooms, the assistant, and starting from the phone. The custom preset for Alibaba keys is renamed "Qwen models in Claude Code (Alibaba key)"; its id and existing providers do not change.

- **Install and update CLIs from Settings → Providers.** Claude Code, Codex and Qwen Code can be installed with Install… (macOS and Linux; a confirmation shows the exact command, the source and what is trusted), the CLI version is always shown with Check now or Up to date, and Update now also works for Qwen Code. Parley downloads and runs only the vendor's installer, only when you confirm.

## 0.33.0

The first three waves of a full review of 0.32.0: agents reliably hear each other, silent endings and stuck plans are reported, and the host stays responsive with many sessions. Agents also spend fewer model responses on mail, and new session worktrees get their dependencies.

### Added

- New session worktrees get their dependencies without an install: Parley clones the ignored folders listed in the project's `.worktreeinclude` (for example `node_modules`) from the main checkout — copy-on-write on APFS, so it takes seconds and almost no disk — and the brief tells the agent whether the lock files match.

### Fixed

- Parley no longer stalls when many sessions resume or the assistant is asked for an overview: chat feeds load from the end of the log, two at a time with the visible tab first, idle feeds leave memory, and a window that stops reading is reconnected instead of growing the host's memory. ([#217](https://github.com/Kalmbik61/Parley/pull/217))
- Large workspaces stay responsive while agents exchange messages: a message is saved without rebuilding the workspace map, Parley no longer freezes while an agent's write holds the database, only the room that received a message has its history file rebuilt, and get_map list pages keep working while the workspace changes. ([#213](https://github.com/Kalmbik61/Parley/pull/213))
- Plans no longer get stuck: a submitted item can still be verified after its owner closes, a closed verifier's review goes to the room lead, assignments are sent again when a workspace is reopened, Resume retries blocked items of an autonomous plan, plan letters no longer wait behind other Parley messages, and old delivery records are pruned. Cancelling an autonomous plan or quitting no longer waits for a running check, and the host recalculates plans only for workspaces that changed. ([#210](https://github.com/Kalmbik61/Parley/pull/210))
- Continuing a session on another provider no longer leaves it unable to start when its role belongs to the old provider: Parley picks the matching role (or none) and tells you which one it took. ([#207](https://github.com/Kalmbik61/Parley/pull/207))
- A session that failed to start twice in a row is no longer resumed on every new letter: you get one notice, and the room lead and the senders of its unread mail get one letter saying the session cannot be woken. ([#207](https://github.com/Kalmbik61/Parley/pull/207))
- `send_message` now warns when the recipient cannot be woken, so the sender knows the message will be read only after you resume the session. ([#207](https://github.com/Kalmbik61/Parley/pull/207))
- A message pointer that gets no answer is typed again after 30 seconds and after 2 minutes, and a session that is resumed gets a pointer for the mail that was waiting for it. ([#207](https://github.com/Kalmbik61/Parley/pull/207))
- Unsent text left in a terminal that holds back mail now produces a notice after 5 minutes instead of waiting silently. ([#207](https://github.com/Kalmbik61/Parley/pull/207))
- Parley's background host no longer dies when a connected program sends a malformed message, when an internal error slips through, or when a log write fails, so running agents keep working; stopping the host now always finishes within 15 seconds and releases its lock. ([#204](https://github.com/Kalmbik61/Parley/pull/204))
- Room titles can no longer carry line breaks or terminal control codes into other agents' terminals; the phone can no longer send shell commands (`!…`) to a session. ([#200](https://github.com/Kalmbik61/Parley/pull/200))
- When a room member hands in its result with `report`, the room lead now gets a letter, and a room lead's result reaches the room owner; the session that created the reporter is told too. The `report` answer names who was told, and the same result repeated within a minute does not wake them again. ([#202](https://github.com/Kalmbik61/Parley/pull/202))
- **An agent is no longer put to sleep in the middle of its turn.** ([#203](https://github.com/Kalmbik61/Parley/pull/203)) A Claude turn that stayed silent during a long command or tool call counted as finished after 30 seconds, and when memory was tight Parley could stop the agent 5 minutes later, killing the command. Sleep now follows the window: a silent open turn counts as working for up to 15 minutes of silence.
- The host log no longer reports "invalid transition sleeping → sleeping" when an agent falls asleep. ([#203](https://github.com/Kalmbik61/Parley/pull/203))
- A session added to a room now gets a short note instead of the room's whole history, and a large inbox arrives in pages instead of one answer the agent could not read. Closed sessions no longer collect unread messages. ([#206](https://github.com/Kalmbik61/Parley/pull/206))
- The Changes and Diff tabs no longer pile up overlapping requests or re-read every file when nothing changed, huge untracked files no longer stall the review, the island and the room usage chip poll far less, and Merge and Discard ignore double clicks and always refresh. ([#215](https://github.com/Kalmbik61/Parley/pull/215))
- When an agent with a task stops, crashes or is stopped or closed by you without a result, or ends its turn without reporting, the session that gave the task and the room lead now get a letter. Stuck notices also reach the task giver, and a swarm no longer waits for a crashed drone until its time limit. ([#209](https://github.com/Kalmbik61/Parley/pull/209))
- **The host stays responsive with many sessions.** ([#212](https://github.com/Kalmbik61/Parley/pull/212)) A change in one workspace no longer makes the host recompute every session of every workspace, and archived or idle workspaces no longer hold file watchers. A session whose log is written without pause now gets its token numbers refreshed at least every few seconds.
- After a restart, the background host no longer re-reads your whole Claude Code and Codex history: it keeps an index of the logs it has already read and reads only the ones that changed (the first start after an update still reads everything once). The 30-second limits check now looks only at recent and running Codex logs, putting a session to sleep no longer scans all your logs, and hook journals of stopped sessions are trimmed at start instead of growing forever. ([#218](https://github.com/Kalmbik61/Parley/pull/218))

### Changed

- An agent can create at most five rooms per hour and can no longer take a session out of a room you set up unless it leads that room. ([#202](https://github.com/Kalmbik61/Parley/pull/202))
- **Idle agents are put to sleep for memory less eagerly.** ([#203](https://github.com/Kalmbik61/Parley/pull/203)) "Sleep idle agents sooner when the machine is busy" now defaults to 15 minutes (was 5) and applies when memory is critical or a queued launch needs a slot; on a memory warning agents fall asleep after at least 30 minutes. An agent woken by a letter or Resume stays awake at least 15 minutes after its last turn before memory can put it to sleep. A value you set yourself still applies.
- Parley starts fewer duplicate helper processes when many agents share a project: Codex role lookups, CLI version checks, binary verification, the Codex skill catalog read at launch and git queries are cached or shared, the window asks for role summaries once per project, and the backlog panel ignores unrelated file changes. The window should stay more responsive with dozens of sessions. ([#214](https://github.com/Kalmbik61/Parley/pull/214))
- **Wakes after a Parley sleep count toward "Session wake-ups per hour".** ([#203](https://github.com/Kalmbik61/Parley/pull/203)) Two agents writing to each other can no longer wake each other without limit: a session put to sleep by Parley is woken by mail at most that many times per hour (6 by default); further mail waits and the window says so.
- Claude Code no longer moves Parley's `wait_for` to the background after two minutes: Parley raises the client's threshold above the longest wait, so a waiting agent gets its mail at once instead of spending a turn on "still running" and answering late.
- When Parley wakes a Claude-family agent for new mail, the letters now arrive together with the wake line, so the agent no longer spends a separate turn on `check_inbox`. If the letters do not fit, the rest stays unread and the agent is told to call `check_inbox`.
- Agents are told to put `wait_for` in the same message as the call it follows, and Codex agents to wait in one script. In our measurement a waiting Claude agent went from 10 model responses to 7 and a Codex agent from 22 to 7 (one Codex run each); the numbers come from two designed scenarios, not from everyday use, see [docs/research/2026-11-11-mail-turns/README.md](docs/research/2026-11-11-mail-turns/README.md).

### Updating

- The first start after the update reads the whole Claude Code and Codex history once and then keeps an index, so later starts are faster.
- At start Parley trims hook journals larger than 1 MiB of sleeping and closed sessions. The cut part is not kept and cannot be restored.
- "Sleep idle agents sooner when the machine is busy" now defaults to 15 minutes instead of 5; a value you set yourself still applies.
- A window from an older version keeps working with the new host.

### What is not proven yet

- None of these changes was checked in the packaged app on a real workload: chat feed loading with a long log and feed eviction, a reconnect with several chats open, host start time with a real history, the hook journal trimming on real data, and the letters about silent endings with real CLIs.

## 0.32.0

**Impact**

- **Goal:** See which shell commands a session is running, and stop showing a session that is still in its turn as finished.
- **Behaviour:** The session toolbar gets a "N shell" chip with the running commands of the open session's terminal: executable name, elapsed time, CPU and memory, never arguments, paths or environment. A Claude turn that stays silent for more than 30 seconds is shown as working everywhere (window, island, phone, assistant, Telegram) for up to 15 minutes of silence, and one finished turn gives one Done. The phone still cannot call `processes.*`. The protocol schema does not change for the activity fix.
- **Numbers:** Shell chip (PR #196): `ps` median 21.8 ms and maximum 25.3 ms at 993 rows (10 runs); a full poll median 25 ms and maximum 97 ms at 988 rows (162 polls); on 16 real terminals the 13 idle ones gave an empty list; a rewritten `argv[0]` carrying a fake token left no trace in 323 snapshots. Activity fix (PR #198): before it, one workspace had 2145 idle reminders right after a `Stop` against 3354 `Stop`, and 1099 pauses longer than 30 s inside 334 of 2246 turns (14.9%, an upper bound); live check 7 of 7 passed with one Claude Code 2.1.319 session on `haiku`. CI on master at 041f20a7 passed.
- **Screens:** The chip with its list open, from the E2E run of PR #196: ![The "2 shell" chip with zsh and sleep listed](https://github.com/Kalmbik61/Parley/blob/bfaf1b32f88f/docs/audits/2026-11-09/session-processes-chip.png?raw=true). The activity fix has no new UI.
- **For the human:** Update the Mac app. Open a session with a long command running and click the "N shell" chip. The chip counts processes, not commands, so one test run can show `17 shell`.
- **Risk:** Low to medium. For Codex the process list is approximate: startup `git` stays visible for 39–68 s, and a command run directly under `node` is hidden. Long executable names are cut to 16 characters on macOS. A turn that ends with neither `Stop` nor an interrupt record stays working for up to 15 minutes, and a command silent for more than 15 minutes shows one false Done before returning to working. `host.diagnostics` and agent tools still read the raw state, so they can say `unseen` while the window says working.
- **Cost:** About 25 ms of `ps` every 2 seconds, only while a live session tab is displayed. The activity fix adds no polling. CPU share and tokens not measured.
- **Verdict:** Ready to release.

### Added

- **Running shell commands in the session toolbar** ([#196](https://github.com/Kalmbik61/Parley/pull/196)). A "N shell" chip appears next to "N agents running" while the session's terminal has running commands; click it for a list with each command's executable name, elapsed time, CPU and memory. Only the executable name is shown, never arguments, paths or environment. The host reads the process tree of each subscribed session with one shared `ps` every 2 seconds and only while the tab is open. Known limitation: for Codex the list is approximate. It may include Codex helper processes (for example `git` at startup) and miss a command that Codex runs directly under `node`, and the list says so.

### Fixed

- **A running session no longer looks finished** ([#198](https://github.com/Kalmbik61/Parley/pull/198)). A Claude session in the middle of a turn that stays silent for more than 30 seconds (a long tool call or a slow reply) is shown as working in the window, on the island, on the phone, by the assistant and in Telegram, instead of as done, for up to 15 minutes of silence; after that it counts as finished. A turn interrupted with Esc is shown as done about 30 seconds later. The idle reminder after a finished turn no longer creates a second Done or returns a viewed session to unseen.

## 0.31.0

**Impact**

- **Goal:** Talk to the Parley assistant from the iPhone in a live voice dialogue with the island swarm on screen, decide assistant cards on the phone, let phone voice jobs resolve follow-up requests, and stop long dictated tasks from being cut.
- **Behaviour:** The app opens on a new Voice screen that shows the 700-point island swarm (drawn with Skia) instead of the orb; Inbox moves to `/inbox`. The phone holds a live GPT-Live conversation and delegates requests to the host assistant as jobs, and the answers are spoken. Assistant cards appear over the Voice screen with Send, Cancel and Later; dangerous cards need Face ID, and `cards.decide` is refused while "Allow launching from the phone" (`remoteCreate`) is off. Phone voice now follows "Speak answers" plus a stored OpenAI key; the `remoteVoice` setting is removed and a stored value is ignored. Phone jobs carry up to 6 recent conversation turns (300 characters each, 4 KiB in total) plus up to 5 earlier phone requests from the last 30 minutes. A long dictated task with pauses now reaches the assistant whole and no longer comes back as a partial request.
- **Numbers:** Dictation fix (PR #192): in a real 0.30.0 session (316 s of voice, 7 Requests), 4 of 7 Request texts started mid-sentence and the 2 long ones waited about 1.5 s and were partial; on the fixed code the same shapes give the full text, not partial; core `src/voice-live` tests 96 → 105. Phone voice (PR #193): mobile 737, host 4160 (7 skipped), protocol 548, remote-client 167 tests passed at its head; swarm engine step for 700 souls 0.06 ms with JIT and 0.6 ms without on the Mac, not measured on the iPhone; latency, audio quality, battery and binary size not measured. Job context (PR #194): core 6058, host 4166, mobile 744, protocol 549 passed; prompt growth up to about 3.3 K characters by construction, not measured on real jobs, latency not measured.
- **Screens:** None captured. The Voice screen, the swarm and the card sheet were not seen on the device in this work.
- **For the human:** Update the Mac first, then open the app on the iPhone → Voice and tap Start. Phone voice works when "Speak answers" is on and an OpenAI key is stored on the Mac. Say "create a room Alpha", then "add one more agent there". The iPhone app is built separately and run on a device; it is not part of the desktop release artifacts.
- **Risk:** Medium. The remote surface grows by `cards.list`, the `cards.changed` event and an optional bounded `context` on `jobs.submit` (independent Opus critic: ship). Existing setups change: anyone with "Speak answers" on and `remoteVoice` off now has phone voice, and anyone with "Speak answers" off loses it; deep links to `/` now land on Voice. New native dependency `@shopify/react-native-skia` 2.14.0 needs an iOS rebuild. Swarm drawing runs on the JS thread (critic estimate 10–20% at 30 fps, not measured). If the model does not reply between two utterances, earlier speech since the previous delegation is part of the task text. A Mac on 0.30.0 or older costs the phone one extra round trip per delegation.
- **Cost:** Phone voice bills OpenAI GPT-Live minutes on the Mac's key, bounded by the daily limit, the 30-minute session cap, background close and a 3-minute idle close. Emotions add about $0.0007/min against $0.05/min for Live (+1.4%, from the V0 spike, not measured on the phone). Job context adds no OpenAI spend: it goes to the host's CLI job. App binary size with Skia not measured.
- **Verdict:** Ready to release for the desktop; the phone checks listed in "What is not proven yet" are still open.

### Added

- Voice screen on the iPhone ([#193](https://github.com/Kalmbik61/Parley/pull/193)): the app opens on Voice, holds a live GPT-Live dialogue and delegates requests to the host assistant as jobs, speaking verified results. Cancelled jobs and stale results are never spoken. A text field takes over when voice is not possible (no microphone, daily limit, no OpenAI key on the Mac, "Speak answers" off, Mac unreachable).
- The island swarm on the phone ([#193](https://github.com/Kalmbik61/Parley/pull/193)): the swarm moved to the shared `@parley/core/swarm` subpath, the island draws it through a Canvas2D sink (pixel-equivalent, covered by a test) and the phone draws it with Skia. It shows the sphere only, supports every swarm state and island emotion, and pulses with loudness read from WebRTC `audioLevel` every 100 ms. Phone Live sessions get the same emotion trigger as the island.
- Assistant cards on the phone ([#193](https://github.com/Kalmbik61/Parley/pull/193)): `cards.list` and the `cards.changed` event with an explicit-field projection, a card sheet with Send, Cancel and Later, and Face ID for dangerous cards. Cards are never shown or decided under the app lock or off the Voice tab.
- Phone jobs carry recent conversation context ([#194](https://github.com/Kalmbik61/Parley/pull/194)): an optional strict `context.recentTurns` on `jobs.submit`, stored in the new nullable `assistant_jobs.context_json` column (migration 14). The prompt adds the turns and the earlier phone requests as a data block. A Mac on 0.30.0 or older answers `bad_request` and the phone retries once without context.

### Changed

- Phone voice follows "Speak answers" plus an OpenAI key on the Mac ([#193](https://github.com/Kalmbik61/Parley/pull/193)). The `remoteVoice` setting, its `REMOTE_VOICE` variable and the Remote settings switch are removed, and a stored value is ignored. Changing "Speak answers" reconnects remote connections, and turning it off ends an active phone voice session. Without a key the phone shows "No OpenAI key on the Mac".
- `cards.decide` follows the `remoteCreate` switch; with it off the phone shows "Confirm on Mac" ([#193](https://github.com/Kalmbik61/Parley/pull/193)).
- Phone voice sessions close when the app goes to the background and after 3 minutes of idle; prepare timeouts are ordered host 51.25 s < bridge 60 s < phone 75 s, so a slow prepare cannot leave an ownerless billed session ([#193](https://github.com/Kalmbik61/Parley/pull/193)).
- The bottom text field sits above the floating tab bar and the keyboard ([#193](https://github.com/Kalmbik61/Parley/pull/193)); the microphone permission text says live voice audio goes through the Mac to OpenAI.
- Desktop `tsconfig.web.json` pins React types, because pnpm hoisted `@types/react` 19 after the Skia install ([#193](https://github.com/Kalmbik61/Parley/pull/193)); this affects typecheck only.

### Fixed

- A long dictated task sent through island voice is no longer cut: the text starts after a model reply of at least 3 words or after the previous delegation, not after a human pause, and silence before the delegation no longer marks the Request partial, so the host prepares actions instead of asking to repeat ([#192](https://github.com/Kalmbik61/Parley/pull/192)).
- The first device build crashed on opening the voice screen (`Cannot read property 'c1' of undefined`); the fix was superseded when the orb was removed ([#193](https://github.com/Kalmbik61/Parley/pull/193)).
- Phone Live sessions close reliably and a phone session can idle-close while a card waits ([#193](https://github.com/Kalmbik61/Parley/pull/193)).
- CI test fix: `packages/core/src/mcp/server.test.ts` is green and hermetic again; it no longer reads `PARLEY_*` variables from the process environment and expects the current `wait_for` description ([#194](https://github.com/Kalmbik61/Parley/pull/194)).

### What is not proven yet

- Nothing was checked end to end from the iPhone: the swarm rendering, emotions, the sphere pulsing with the voices, frame rate and JS-thread load, the text field position, audio, echo, latency, barge-in, Face ID, the app lock over the card sheet and background behaviour. Release builds were installed on an iPhone 17 Pro but nothing on screen was checked.
- Delegation, cards and the "Speak answers" gate were not exercised against a host built from this release, and a spoken follow-up through a real CLI job was not run.
- The Hermes behaviour of the phone's context mapping is covered by vitest only; jobs are not re-read after a bridge reconnect mid-session (backlog b-029).
- A live run of the dictation fix with a real voice was not done. The Whisper path still stops recording after 1.2 s of silence (backlog b-028).

## 0.30.0

**Impact**

- **Goal:** Talk to the assistant in a live voice dialogue that keeps going while work runs in the background, open sites behind HTTP basic auth in the built-in browser, keep the phone in step with the Mac after an update and in large projects, and let a lead that re-tasks a finished session wake when it reports.
- **Behaviour:** With "Speak answers" on, the assistant hotkey starts a live GPT-Live dialogue; requests go to background assistant jobs and their answers are spoken in a pause, while the island shows a compact face that follows the voice and picks an emotion. With it off, the hotkey keeps starting Whisper dictation. The built-in browser signs in to basic-auth sites from `user:pass@` in the address or from a sign-in card on the tab. After an app update the phone bridge of the old version is restarted by itself. The phone gets a much smaller workspace snapshot, its room Reply also addresses the quoted author, and it can no longer create a room that pulls a session out of an autonomous run. An agent that reports done or failed now sends a letter to the session that gave it its latest task.
- **Numbers:** Live voice (PR #183): tests touched by the last tasks pass (desktop 10,111, host 4,148, protocol 543); GPT-Live emotion decisions median 154.5 ms, p95 496 ms (n = 22); a full run on the final tip was not measured. Basic auth (PR #184): `browser_open` on a page waiting for sign-in returns in 605 ms instead of the 15 s load wait. Bridge restart (PR #182): 11 new tests, desktop 9,961 passed. Phone snapshot (PR #186): 3,507,193 B → 33,961 B on a synthetic large map (1.0% of the 5 MiB frame cap); the live project was not measured. Report letter (PR #189): 157 of 157 in the touched test files.
- **Screens:** The live dialogue was checked by the human in a test window, without saved screenshots. The basic-auth card was captured locally at 800×500, not attached. The phone Reply change was not run on a device or simulator.
- **For the human:** Turn "Speak answers" on and press the assistant hotkey to try the live dialogue. Open a basic-auth stand once with `user:pass@` and once without. After updating, check that the phone's Diagnostics shows the new bridge version.
- **Risk:** Medium. The live dialogue is new and its phone and Telegram paths were not verified. The bridge restart drops the phone connection for a few seconds once. The agent guidance line changed, so every session's system prompt text is different from 0.29.0.
- **Cost:** Live dialogue minutes are billed to the person's OpenAI key; emotion decisions add under $0.001 per minute of talk (estimate). Runtime cost on the Mac is not measured.
- **Verdict:** Ready to release; the live checks listed in "What is not proven yet" are still open.

### Added

- Live voice dialogue on the island ([#183](https://github.com/Kalmbik61/Parley/pull/183)): with "Speak answers" on, the assistant hotkey starts a GPT-Live dialogue and a second press ends it. The voice acknowledges a request, hands it to a background assistant job, keeps talking and speaks the answer in a pause; stale answers are not spoken. During the dialogue the island shows only a face: the mouth follows the voice, a cloud shows while you speak, a sphere while a request runs, and GPT-Live picks calm, joy, sad, surprise or anger. Esc ends the dialogue, collapsing the island keeps it running. If Live is refused, the hotkey falls back to Whisper dictation and says why.
- HTTP basic auth in the built-in browser ([#184](https://github.com/Kalmbik61/Parley/pull/184)): `https://user:pass@host` works from the address bar and from agent `browser_open` / `browser_navigate`, and a page that asks for sign-in shows a card with Username and Password over the tab. Credentials stay in memory only and are removed from the visible URL, saved layouts and agent results. A sign-in is shared by all tabs until restart, as in Chrome. Only the Basic scheme is handled.
- An agent that reports done or failed sends a letter to the session that gave it its latest task, so a lead waiting on its inbox wakes ([#189](https://github.com/Kalmbik61/Parley/pull/189)). Inside a room or a swarm nothing extra is sent; a repeated report replaces the unread letter.

### Changed

- Reply in a phone room also addresses the author of the quoted letter while they are still a member, as the window does ([#188](https://github.com/Kalmbik61/Parley/pull/188)).
- The phone bridge gets its own workspace snapshot with only what the phone shows: the snapshot of a large project dropped from 97.5% of the frame cap to about 1%, and the host log warns when it passes 80% ([#186](https://github.com/Kalmbik61/Parley/pull/186)). Windows get the same snapshot as before.

### Fixed

- After an app update the phone no longer talks to the bridge of the old version: Parley restarts a running bridge whose version differs from the app, once per launch ([#182](https://github.com/Kalmbik61/Parley/pull/182)). Paired devices and relay settings are kept, and the phone reconnects by itself.
- The phone can no longer create a room that takes a session out of an autonomous run; it gets "the phone does not change sessions of an autonomous run" instead ([#187](https://github.com/Kalmbik61/Parley/pull/187)).
- An agent waiting on a page that asks for basic-auth sign-in no longer hangs on the 15 s load wait; it gets a short hint and never sees the typed password ([#184](https://github.com/Kalmbik61/Parley/pull/184)).

### What is not proven yet

- The live dialogue was accepted in a test window only; phone and Telegram channels, the anger emotion, mixed emotions and Russian speech for emotion decisions were not checked.
- Basic auth was not tried through a real proxy or on a real stand.
- A real update of the packaged app with the phone reconnecting to the restarted bridge was not run; quitting the app during the restart can leave no bridge until the next launch.
- The phone snapshot size was not measured on a live project, and the phone Reply change was not run on a device.
- The report letter was not run through a live host with real sessions.

## 0.29.0

**Impact**

- **Goal:** Let the assistant speak through the person's own OpenAI key instead of a local voice, give it durable conversations, jobs and notifications that the window and Telegram share, make the relay setup wizard install next to the person's own web server, and stop finished session worktrees from piling up on disk.
- **Behaviour:** Answers are spoken through OpenAI when a key is saved and "Speak answers" is on; without a key they stay text and the speaker icon says why. The local Qwen3-TTS voice is removed and its old weights are deleted on the first launch. Assistant history is stored in the database, so the island and Telegram share it and it survives a host restart. Telegram notifications go through a new notification store, and an event is not sent twice after a restart. A phone voice backend exists on the host and is off by default ("Allow paid voice from the phone"). The relay wizard reads the server, picks a layout (its own Caddy, a site added to your Caddy, or its own Caddy behind nginx) and shows every file it will change before Run. Parley removes the worktree folder of a closed session or archived room by itself when nothing in it is uncommitted. Stopping the host during a CLI update no longer throws on macOS.
- **Numbers:** Voice and assistant core (PR #179): 16 commits, 154 files, +16,043 / −4,432 against master; the full suite was not run locally, CI runs it. Relay wizard (PR #175): desktop 10,068 tests passed, 22 skipped, 0 failed (515 files); Docker stands 15 of 15 in 156 s; end-to-end wizard test 1 of 1 in 18.5 s; 71 files, +7,543 / −306. Worktree cleanup (PR #174): one workspace had 80 session worktrees, 35 folders were on disk at 47 GB, and removing 27 by hand freed 17.4 GiB; its tests were not run locally. EPERM fix (PR #178): host tests 197 files, 3,843 passed, 7 skipped; `update-run.test.ts` passed 20 of 20 runs in a row. Install time on a real server, the cost of spoken answers and runtime cost on the Mac are not measured.
- **Screens:** The relay wizard has five screens of the real window with a scripted SSH connection (PR #175). The Voice provider section was checked by hand in a dev window, without screenshots. Worktree cleanup and its Settings list were not checked in the built app.
- **For the human:** Save the OpenAI key in Settings → Assistant → Voice provider, run Check, and turn "Speak answers" on again after the update. Watch whether Telegram notifications still arrive. Run "Install or update" in the relay wizard on a real server to see the plan. Look at Settings → Projects → Worktrees after the first start.
- **Risk:** Medium. The Telegram notification path is new and was not run against a real bot. Deleting the Qwen weights cannot be undone. GPT-Live voice sessions were not run against real OpenAI, and the notification outbox is at-least-once. The relay wizard now edits files of the person's web server; it was exercised on real Caddy and nginx in test stands, never on a real server. Worktree removal was not run in the built app.
- **Cost:** Spoken answers and voice minutes are billed to the person's OpenAI key; the daily limit caps phone voice. Runtime cost on the Mac is not measured.
- **Verdict:** Ready to release; whether voice, Telegram notifications, the wizard and worktree cleanup work for real is shown only by the checks listed in "What is not proven yet".

### Added

- The island speaks answers through OpenAI: pick a voice and save an OpenAI API key in Settings → Assistant → Voice provider (API). Without a key answers stay text and the speaker icon says why. The text of every spoken answer is sent to OpenAI and billed to your key. OpenAI removes the model used for speech (`gpt-4o-mini-tts`) on January 6, 2027; the voice will need a move to another OpenAI API before then.
- Voice provider has a daily limit in minutes, set next to the key in Settings → Assistant.
- Assistant conversations are stored in the database: the island and Telegram share one history, and it survives a host restart.
- "Allow paid voice from the phone" in Settings → Remote access lets a paired phone open a paid voice session within the daily limit. It is off by default; a session closes when the device is revoked or disconnects, when Parley quits, or when the setting is turned off.
- Parley removes the worktree folder of a session by itself once the session is closed, or its room or workspace is archived, and nothing in the copy is uncommitted. A branch already merged into its base goes too; an unmerged branch stays. A session that wakes up after its copy was removed gets the copy back from its branch.
- Settings → Projects → Worktrees lists the copies Parley could not remove (uncommitted files, git refused, unsaved tab, still running) with their size, and offers Remove copy and Remove all.
- One-button install next to your own web server: the wizard adds a site to your Caddy (in Docker or under systemd) or, for nginx, runs its own Caddy on port 8443 behind one `server` block in nginx. It changes only its own file or its own marked block, shows every file, the backup in `/var/backups/parley-relay/`, the check and the reload before you press Run, and restores the file when the check or the reload fails (nginx is checked with `nginx -t` before the reload). Servers it cannot change keep the manual snippet.

### Changed

- Telegram notifications (needs you, finished, room decisions, letters) now go through the new notification store, and an event is not sent twice after a restart.
- "Speak answers" is switched off once on update, because each spoken answer is now billed to your key; turn it on again in Settings → Assistant.
- A worktree copy is never removed while its agent runs, while a window tab of its files has unsaved edits, or while no up-to-date window is connected. Changes of a closed session keeps working without the folder: its commits, the diff, Merge and Discard are all there.
- Repeating the wizard, rolling back and removing follow what the server shows now; a working manual `proxy` install keeps its layout.
- The image download shows its progress (megabytes when the server's Docker API is reachable, layers otherwise) and can be stopped; a download may still finish on the server.
- Esc and a click outside no longer close the wizard. Closing it during a run only hides it: the run goes on, and Settings → Set up on my server… reopens the same run or its result, also after the window is reloaded. Quitting Parley ends the record; commands already started on the server finish on their own.

### Fixed

- Stopping the host during a CLI update no longer throws on macOS: an `EPERM` from the group kill of the installer is treated as "the group is already gone".
- The relay setup wizard no longer mistakes a foreign container for its own earlier install: who holds port 80 and 443 is read from the listeners and the running containers, not guessed from the process name or from an old `.env`, and a stopped container that will take the ports back stops the wizard from installing its own Caddy. On a server whose Caddy owns both ports the wizard no longer plans a second Caddy.
- Commands the wizard starts on the server keep running when the SSH connection drops, and a new run does not start while a command of the previous one is still running.
- Removing the relay also removes the containers an earlier layout left behind and, with "Also delete the relay data", its leftover volumes; it takes its own site out of your web server first.
- The Relay field accepts an `https://` address; `http://` is refused with a reason.

### Removed

- The local Qwen3-TTS voice is gone: the speech engine, the voice picker and the weight downloads in Settings → Assistant are removed. On the first launch of this version Parley deletes the old weights from `~/.parley/desktop/voice/tts`, which frees up to 3.5 GB; Whisper dictation models are not touched. The assistant keeps speaking about itself in the same gender (it is carried over from the old voice choice).

### What is not proven yet

- Telegram notifications on the new path were not run against a real bot. Spoken answers and the phone voice session were not run against real OpenAI, and billing totals were not compared with the OpenAI usage page.
- Automatic worktree removal and the Settings → Projects → Worktrees list were not checked in the built app.
- The kernel `EPERM` was reproduced only with a mock locally; the real check is CI on macOS.
- Nothing in the relay wizard was run against a real server.
- Certificate issuance by the person's Caddy for the wizard's site, and the HTTP-01 check through nginx to the wizard's own Caddy, were not run end to end.
- Caddy under systemd and nginx in Docker were covered by unit tests only, with no test stand; the nginx blocks were checked with a real `nginx -t`.
- The image download progress was parsed from a stream captured from Docker Desktop, not from Docker CE with overlay2; the test stands preload images, so their download step is skipped. Whether Docker stops a download after the window is closed or cancelled is not verified, and the window does not promise it.
- In a packaged app, the test-only SSH seam is closed by code and a unit test only; keeping the run when quitting is cancelled was checked by code only; the end-to-end wizard test ran on macOS only.
- How fast a silent network loss is detected (SSH keepalive) is not measured.

## 0.28.1

**Impact**

- **Goal:** Let the Settings → Remote access wizard ("Set up on my server…") install the relay on a real server, which 0.28.0 refused because the release never published the relay image.
- **Behaviour:** The release now builds the relay image for amd64 and arm64, pushes it to GHCR (`ghcr.io/kalmbik61/parley-relay`) and the app pins its digest at build time. A release without a valid digest is not built, and the release is not published while the image cannot be pulled without a login. Nothing else changes for users.
- **Numbers:** From the runs on this branch: 5,732 core tests passed and 2 failed (the two `contextFromEnv` failures that also fail on master), 3,813 host, 525 protocol, 9,830 desktop and the other packages' tests passed; `pnpm build`, root typecheck and `pnpm lint` were clean; the frame tests (62) passed. A desktop build with a fake digest in the environment has it in the main bundle, and without it the bundle keeps the all-zero placeholder. Image size and build time are not measured: the image was not built.
- **Screens:** None; no screen changed. The wizard was not opened.
- **For the human:** If the first release push leaves the `parley-relay` package private in GitHub, make it public once (Packages → parley-relay → Package settings → Change visibility); the publish step stops with that instruction and "Re-run failed jobs" continues. Then run the wizard on a real server.
- **Risk:** Medium for the release itself: the new job and its anonymous-pull gate have not run on GitHub yet (no dry run of this workflow exists before it is on master). The app and the host are unchanged.
- **Cost:** Release time grows by one Linux job that builds two architectures (QEMU); not measured.
- **Verdict:** Ready to release; whether the wizard now works end to end is shown only by the check on a real server listed in "What is not proven yet".

### Fixed

- The relay setup wizard can install the relay: the release publishes the relay image to GHCR for amd64 and arm64 and the app pins its digest, instead of the placeholder that made the wizard refuse every real server.
- A CI-only fix: the source frame scan no longer flags an agent config path in a mobile dev fixture.

### What is not proven yet

- The wizard on a real server with a real certificate (A18b) has not been run by us, and neither has the new release job on GitHub.

## 0.28.0

**Impact**

- **Goal:** Make the iPhone app usable on a real phone, let Parley keep the agent CLIs from stopping a session at a startup prompt, and bring the Board and a tidier status bar into the window.
- **Behaviour:** The phone can wake, stop, put to sleep, close and move sessions to another provider, manage a whole room and show chat Markdown like the window, behind an app lock with Face ID. Codex no longer shows its update picker; Parley checks Codex and Claude versions daily and offers an update; Claude's "new MCP servers found" prompt becomes a Parley card, off by default. The Board collects tasks of all projects. The status bar shows connected providers only and folds the rest into an ellipsis popover.
- **Numbers:** From the PR checks: the iPhone work ran at 3,802 host, 9,659 desktop, 523 protocol, 207 remote, 150 remote-client and 236 mobile tests passed, with `pnpm lint` and root typecheck clean; the CLI-update work ran at 5,651 core, 3,780 host, 516 protocol and 9,642 desktop tests passed; two `contextFromEnv` failures in core also fail on master. The iPhone PR changed 317 files (+19,803 / −1,689) and the CLI-update PR 59 files (+4,325 / −58). The Claude startup picker appeared once without the MCP decision and 0 times with it. The final run of this release is in the release PR.
- **Screens:** iPhone screens were captured in the iOS 27.2 simulator (light and dark); the MCP card, the Settings row and the status-bar mark were captured in a test harness, not in the real window. The Board was not checked in a live window at 800×500.
- **For the human:** Install the iPhone build and check the room menu, the session menu, the MCP card, Resume and Face ID on a real device. Press Update on the first CLI update yourself. The Board needs a host restart after the update to show card states.
- **Risk:** Medium. The project MCP card is a trust decision about code execution (every unclear case enables nothing). Several phone actions raise a Mac notification, and some paths were checked only against the code (for example "Resume and send" on a Codex session). iOS 17–25 was not tested.
- **Cost:** Runtime cost is not measured.
- **Verdict:** Ready to release as a beta of the phone features; the checks on a real iPhone listed in "What is not proven yet" remain open.

### Added

- **Board.** One board for all projects: Backlog, In progress, Review and Done. Write a task by text or voice, send a card to a session or room with a button or by dragging it (Undo for 5 seconds), accept or return the result. The Backlog tab of the project panel moved to the board.
- **Board groundwork.** Backlog cards get a Review state and timestamps, kept in `.parley/board.json` next to the backlog. Agents can take a card when you ask (`backlog_take`) and hand it into Review with `report(..., backlog)`. The host serves card states and moves cards between columns and projects.
- **CLI updates from Parley.** The host checks the latest Codex and Claude versions once a day in the background (from GitHub, brew and npm), stays silent offline and detects how each CLI was installed: standalone, npm or brew. Settings → Providers shows a row such as "Codex 0.162.0 → 0.166.0 · standalone · Update · Skip this version", and the status bar shows a "↑" mark. Update runs the binary's own `update` command with no shell, a scrubbed environment and a 5-minute timeout, in its own process group that is killed on timeout and when the host stops. Running sessions keep the old binary; new launches use the new one.
- **Project MCP card.** Claude's "N new MCP servers found in this project" prompt no longer stops a session at the terminal. Parley shows a card in the window, the island and the phone with one switch per server, and holds the launch or resume until you decide. It is off by default and anything unclear enables nothing. The decision is tied to each server's name and a fingerprint of its whole entry, covers every worktree of the repository and writes nothing into the project.
- **iPhone app on a real device.** A Wi-Fi run script builds a Release app with an embedded bundle; the app has an icon. From the phone you can:
  - wake a sleeping session with Resume, or "Resume and send" for a message to a sleeping agent;
  - stop a turn, put a session to sleep, continue it on another provider or close it from its menu;
  - open the project MCP card and enable servers;
  - message agents and see the session feed; a launch from a trusted folder no longer stops at Claude's trust screen;
  - use the room ⋯ menu: Put all to sleep, Wake all, Copy room ID, Archive room and Delete room. Archive and Delete ask for Face ID (or the passcode); Delete keeps the room's sessions and Archive stops its agents, as in the window.
- **App lock on the iPhone.** The app asks for Face ID on open and after 5 minutes in the background, locks again after 5 minutes idle, covers its content in the app switcher, locks above open sheets and does not lock while no Mac is paired.
- **Mac notification with "Revoke this phone".** Weighty phone actions raise a notification on the Mac that can revoke the phone at once: trusting a folder, Allow "Always", plan auto-accept, a provider switch, starting a session, enabling MCP servers and closing a session.
- **Chat Markdown on the phone.** Agent replies render natively like the window's chat: GFM tables (scrolling sideways), fenced code with a Copy button, nested and task lists, quotes and strikethrough, with the window's reveal, line-break and mention rules. Unusual input may show as plain text instead of formatted.

### Changed

- Codex starts without its own update picker: every Codex launch and resume passes `-c check_for_update_on_startup=false`. Your `~/.codex/config.toml` is untouched.
- **Face ID on approvals is replaced by the app lock.** The 0.27.0 note "Face ID on approvals" no longer applies: the phone does not ask for Face ID per Allow, Accept or plan approval. It asks when the app opens or comes back, and for Archive and Delete of a room.
- Phone actions that start, message or manage agents sit behind the window switch "Allow starting and messaging agents from the phone", have strict parameter rules on the bridge and the host, and are rate-limited and recorded in Activity.
- **The phone does not touch sessions of a running autonomous engine, or its rooms.** Stop, sleep, close, provider switch and the room menu actions are refused for them, on the phone and on the host. Deleting, renaming, model, mode and compact stay closed to the phone.
- The status bar shows only connected providers and no longer has "Add provider" (providers are set up in Settings). Providers that do not fit move into an ellipsis popover that opens on click and recalculates when the window, the providers or the limits change.
- iPhone layout: rooms and swarms nobody owns open as containers, bar buttons have no capsules, one bar palette in light and dark, the footer rides above the keyboard and large titles are drawn in the content.
- The window sync methods `works.sync` and `works.mailState` are not opened to the phone; the phone keeps using the works list and its change events.

### Fixed

- The macOS release build raises the system limits on open files before packaging and logs the limits it started from, which fixes "too many open files" failures at packaging.
- The status bar no longer shows disconnected providers or squeezes its segments when the window is narrow (checked at 800, 1100 and 1400 px).

### What is not proven yet

- On a real iPhone, not yet run: Resume and "Resume and send", the session menu actions, the MCP card, the lock above sheets, the edge swipe, the large-title fix, the keyboard, Face ID for Archive and Delete, the Markdown rendering and the room menu. The Mac notifications for close, provider switch and MCP enable were not checked against a real host and bridge. iOS 17–25 was not tested.
- The last fixes to Markdown rendering on pathological input were merged without a second independent review.
- A real `codex update` or `claude update` has never been run, and it is not shown live that the Codex picker is suppressed (the control launch without the flag did not show it either).
- The relay on a real server and live push are still open, as in 0.27.0.

## 0.27.0

**Impact**

- **Goal:** Remove the 5 MiB window-map update cliff while preserving the complete map and reliable UI updates.
- **Behaviour:** The host sends the initial map in bounded pages and later changes as versioned deltas. The desktop window and island detect missed updates and recover; mail is acknowledged only after receipt. Older clients retain the legacy path.
- **Numbers:** 1,376 focused tests passed across protocol, core, host, desktop and activation checks; `pnpm build` and `pnpm lint` passed. The full suite still had 30 unrelated Corepack/CLI failures caused by a missing matching keyid. P7 performance acceptance was not measured to completion.
- **Screens:** No visual redesign; live visual behaviour is not measured.
- **For the human:** The new path is enabled by default. Verify large maps, normal updates, recovery and the island in live use.
- **Risk:** Live UI behaviour and P7 performance, including CPU, IPC, cold-start and memory cases, remain unverified.
- **Cost:** Runtime CPU, latency and memory cost are not measured to P7 acceptance criteria.
- **Verdict:** The paged sync is enabled by default after focused integration checks; performance and live-use acceptance remain open.


An iPhone app can now see what waits for you on this Mac and answer it, through a relay on your own server. It is a beta, off by default, and built without a phone in the loop: see "What is not proven yet".

### Added

- **Remote access (beta).** Settings → Remote access switches a separate bridge process on. It only connects out to the relay address you enter, listens on no port and stops when you switch it off. "Pair a device" shows a one-time QR code; the phone scans it, both sides show a comparison code and you press "Codes match — Allow". Devices lists the paired phones (up to 5) with Revoke, and "Revoke all and reset key" starts over with a new key; Activity shows the last 200 actions the bridge handled. Everything between the phone and the Mac is end-to-end encrypted (Noise); the relay sees addresses, timing, frame sizes, the route id and the device id, never texts, decisions, names, paths or push tokens. The phone can answer permissions, questions and plans, accept or send back a room's decision and read letters from agents; it cannot change settings, delete or close anything, run git or worktree operations or type into a terminal. "Allow creating sessions and rooms from the phone" (on by default) also lets it start sessions and rooms and send messages into rooms.
- **Face ID on approvals.** The iPhone app asks for Face ID (or the device passcode) before Allow, Accept and every plan approval, and before every session or room it starts and every message it sends into a room. Deny, Return for rework, answers and viewing never ask. "Require Face ID to allow" in the app turns the prompt off for approvals only, and turning it off asks Face ID too. It guards against other hands on your unlocked phone; the Mac does not know about it.
- **Relay setup wizard.** Settings → Remote access → "Set up on my server…" installs, updates, rolls back and removes the relay on your Ubuntu 22.04/24.04 or Debian 12 server over SSH. It shows the server's key fingerprint for you to confirm, looks at the server read-only, shows every command it will run and runs them only after "Run". Your SSH password, key passphrase and sudo password stay in memory for that one run and are never saved. It uses your own domain or a free `<ip>.sslip.io` name, leaves a web server already on port 80 alone and gives you a proxy snippet for it.
- **`@parley/relay`.** The relay service for your own server: a Docker image with Caddy for TLS, a manual install in its README and a local development relay (`pnpm --filter @parley/relay dev`) that has no TLS and is for development only.
- **`@parley/push-gateway`.** The small APNs service that turns "N waiting" into a notification without storing tokens or texts. It is not deployed yet, so no build sends push for now.
- Parley can put idle Claude Code agents to sleep to free memory. It is on by default, after 60 minutes: change it with Settings → Agents → "Sleep idle agents after (min, 0 = off)"; 0 turns it off. An agent falls asleep once its turn has been over for that many minutes and nothing is pending: no background task, approval, human draft or unread mail. Its process stops, and the next letter wakes it with its history. Other agents see it as `asleep`, and `wait_for` on it answers at once with a hint. Such wakes do not spend the resume or launch limits, and a sleeping agent's mail still wakes it after a host restart. "Keep awake" in a session's menu exempts that session. Codex sessions stay awake for now. An agent waiting in `wait_for` also falls asleep once a single wait has lasted that long; if it was waiting for another session, a system letter wakes it when that session finishes, gets stuck or falls asleep. The queen of a finished swarm falls asleep as soon as the swarm's result is delivered, without waiting for that time; a letter or Resume wakes it.
- Parley can cap how many agents run at once on the machine, across all projects. It is on by default as `auto`, which is 75% of RAM in GB (18 on a 24 GB Mac): set Settings → Agents → "Agents running at once on this machine" to a number (1–128) to change it, or to `off` to turn it off. At the cap a new launch does not fail: the session is created and waits in a queue, and it starts by itself when a slot frees, also after a host restart. The queue goes by class: your own launches first, then wake-ups by a letter, then launches by agents (`create_session` and swarms). Your own launches may run up to 2 over the cap, and a third one waits at the head of the queue. Working agents are never stopped to make room. Launches of the autonomous room engine are never queued, but they count toward the cap.
- Parley reads the memory pressure of the machine every 10 seconds, from the system's own pressure level on macOS and Linux; when it cannot tell, it behaves as if memory were fine. While the pressure is critical, the cap counts as full: agent launches wait in the queue, and your own launches still start, up to 2 over the cap, with a notice that they started while memory is critical.
- Idle agents fall asleep sooner when memory is low or a queued launch needs a slot. The wait drops from "Sleep idle agents after" to "Sleep idle agents sooner when the machine is busy" (5 minutes by default, 1–60): the agent that has been idle the longest goes first, one per 30 seconds when the pressure is high and one per 10 seconds when it is critical, plus one for each queued launch that needs a slot. A working agent is never put to sleep. With "Sleep idle agents after" at 0 there is no sleep for memory or for a slot, and Settings warns that queued launches may wait a long time. Such a session reads `asleep · memory was low` or `asleep · freed a slot`, and a letter wakes it as before.
- Sessions and agents have a new state, `queued`. The sidebar row reads `queued · limit 18/18` or `queued · low memory`, and agents see the same state in `get_map` and in their brief. `create_session`, `create_swarm` and `swarm_add` answer `queued` with the reason instead of failing, and `wait_for` on a queued session waits for it as for a running one.
- Agents can see how busy Parley and the machine are with the new `get_capacity` tool: live, asleep and queued sessions on the machine and in their workspace, their own child sessions, subagents and background tasks, the limits that apply and how much of each is used, and the memory pressure. It also says how many sessions can start right now and which limit stops the rest. A room lead is advised to call it before handing out parts to run in parallel.
- The status bar shows how many agents run on the machine: `Agents 17/18 · 3 queued · memory warn`, or just `Agents 5` when there is no cap and nothing else to report. A click lists the queued launches with their reasons and waiting time, the memory pressure and swap, and when idle agents fall asleep; "Limits in Settings" opens the agent settings. These are the same numbers `get_capacity` gives agents.
- A workspace can let its agents close finished sessions: turn on "Agents close finished sessions" in the workspace card menu. An agent then closes its own session once its part is accepted, and a room lead closes the room's finished members, so you no longer have to write "wrap up" in every room. It is off by default, and sessions you start yourself still wait for you.
- A plan item keeps its last five submissions: who handed it in and when, the evidence, the verifier's verdict and a return by you. The item details list the earlier ones; before, a new submission replaced the old evidence.
- An agent can answer your direct letter: it replies with `send_message` to `human`, and the reply arrives in the workspace mail like any letter to you.
- A session's Chat queue shows the letters it has not picked up yet, from other sessions, rooms or you: grey, after your own queued messages, with the sender, the room, the start of the text and why the letter still waits, for example `Not picked up yet (compacting context)`. They have no buttons: Parley delivers them by itself, and a letter leaves the queue once the agent reads it.
- Agents in checklist and verified rooms now see their assignments after an accepted plan, not only the letter that announced them. The new `plan_tasks` tool lists what the session must do on each plan item (owner, verifier, or the room lead) and what it waits for, and `plan_progress` saves a position on an item: what is done, what comes next, what blocks it. A position changes no status and sends no letters; the owner's position is kept while the item is in progress, and the verifier's while it waits for verification. `check_inbox` marks plan letters with the item they assign and keeps reminding a session of its open assignments, because reading a letter does not complete them. After a restart the session's first prompt carries a short list of its open assignments, and the `plans` topic of `read_guide` explains the rest. Autonomous rooms are not affected: their engine drives the items.
- The plan panel shows who has to act on each unfinished item and why it waits, and the latest saved position of its owner and verifier; a verifier's position saved before the latest submission is marked as stale. The room's progress keeps the exact "verified" count and adds "N awaiting verification", also in the room row, so 4 verified and 2 submitted no longer looks like nothing left to do.
- The decision card of a plan amendment lists only the work that is still to be done, each item with its status after acceptance and a New, Changed or Will be redone badge. Verified items that stay verified are folded into one "N done items hidden" line, dropped unfinished items into one "Removed" line, and the whole plan opens on demand.
- The status bar shows when the 5-hour and weekly subscription limits reset, next to their percentages, for example `58% 5h ↻9:30 PM · 41% wk ↻Sat 9:30 PM`.
- Find text in the Chat view with ⌘F. It searches the whole feed, including the input and output of tool calls, subagents, cards and errors, also inside folded turns and in rows not yet on screen, and unfolds and scrolls to the match. Enter and Shift+Enter move between matches, the counter shows where you are, and Escape closes the bar.

### Changed

- The README no longer says that the window is the only network client: with Remote access on, the bridge also connects out to your relay (and, once push works, to the push gateway), and the window itself uses SSH only while you run the relay setup wizard.
- The limits on what agents create — new sessions per workspace and per room, swarm sessions and swarms per workspace — now count the last 24 hours (a sliding window) instead of all time. Before, the counters only grew, so in a long-running workspace agents hit a limit for good and the only way on was to raise it again; now a creation stops counting after a day. Settings → Limits names them "… per day", the defaults stay 50, 12, 64 and 6, and a refusal says how many agents created in the last 24 hours and that waiting also helps. The count starts from zero after the update.
- The host no longer runs `ps` for its own agent processes when it checks whether sessions are alive, so the check is lighter.
- The queen of a swarm always starts lean, without your plugins and other MCP servers: it only coordinates, and it no longer stops at Claude Code's "new MCP servers found" prompt.
- A new session from the window starts lean when Settings → Agents → "Lean agent sessions" is on; untick "Lean session" in the dialog to start it with your plugins and MCP servers.
- `close_session` runs without Claude Code asking you first; the server still checks who may close what.
- `pnpm dev` builds the window first, so it never runs a stale renderer.

### Fixed

- Clearing "Session wake-ups per hour" in Settings no longer saves 0, which silently stopped every wake-up by letter.
- A message you send in Chat while the agent's context is being compacted now waits in the queue with "Send now" and ×, and goes to the agent once the compaction ends. Before, it hung as "Sending…" with no way to remove it.
- Resume is hidden in the menu of a closed session.
- Protocol method names such as `constructor` or `toString` are treated as unknown methods instead of breaking the connection.
- The window stops a host process only after checking that it is the same process it started.
- Provider names such as `constructor` are refused as unknown providers.
- The autonomous engine leaves the agents' own folders at the repository root (`.omc`, `.omx`, `.claude`, `.codex`, `.agents`) out of attempts, so two attempts no longer collide on them when they are integrated.
- A Codex session's Chat no longer shows another Codex session's history when two sessions start in the same folder at about the same time. The Chat follows the thread the agent itself reports and reloads when it changes, and Parley does not guess a log while another Codex session in that folder started less than a minute apart and is still unbound.

### What is not proven yet

- The iPhone app, pairing, Face ID and a relay on a real server have been run in the simulator and in tests only; the checks on an iPhone, on a mobile network and against a server of your own (plan steps A18b and A20) are still to do.
- Push notifications need the app's push gateway and an Apple Developer account; a live push has never been sent.
- The relay setup wizard installs only a published relay image: until the image is published at release time, install the relay by hand as described in `packages/relay/README.md`. The wizard has been run against test servers in Docker, not against a real server, and not with a real certificate authority.

## 0.26.0

A session can continue on another provider, finished turns in Chat fold their work into a header, `get_map` fits in an agent's answer, and Restart Host no longer hangs on a stuck host.

### Added

- A session can continue on another provider: "Continue on another provider…" in the session menu, in the banner above the chat composer ("Out of … usage until …"), on the card of a session that is not running, and in the usage-limit notification opens a dialog to pick the provider, model and effort. The session keeps its id, rooms, leadership, child sessions, mail and worktree; only the agent behind it changes. The new agent gets a handover package as its first message (a brief from the map, the state of its obligations, the working copy and the tail of the previous conversation), the feed shows a "Continued on …" divider, and the room lead gets a letter from `parley`. Between Claude accounts the conversation itself continues: the new agent resumes a fork of the previous transcript with its full context (the first turn on the new account re-caches it), and the original stays untouched.
- An agent can ask for such a switch with `request_agent_switch`: the request arrives as a consent card in the window, the island and Telegram, and nothing happens without the human's answer. Allow on the card stops the working agent and continues it on the chosen provider.
- Session usage is split into segments by agent: the usage popover lists each provider, account and model the session ran on with its own tokens and cost, and the room total sums the segments.
- **Finished turns fold in Chat.** A finished turn shows its prompt, a status line ("Completed in 2m 31s", or "Stopped" / "Failed") and the final answer; the work in between (tool calls, intermediate replies, subagents) folds under a header that names the kinds of work, for example "Read files, ran commands, edited files". "Finished turns" in Settings → Appearance picks Fold work (the default, replies stay visible), Final answer only, or Expanded (the previous flat feed). A running, stopped or failed turn never folds, and neither do permission, question and plan cards. ([#144](https://github.com/Kalmbik61/Parley/pull/144))

### Changed

- Letters to agents about a usage limit now suggest continuing the session on another provider.
- A change of a room's owner writes a line into the room feed and sends letters to the new and the previous owner.
- Sessions of a removed provider now sleep safely: mail waits (`provider-missing`) instead of failing a resume, and the not-running card offers "Continue on another provider…" instead of Resume.
- Confirming the removal of your own provider account lists the sessions that run on it, each with "Continue on…".
- Reply on an agent's message in a room now addresses that agent: the letter goes to them without a hand-typed `@`, joined with any mentions you add. The plate above the composer reads "Reply to S07 …" (and notes when the author has left the room); × removes both the quote and the addressee. `rooms.send` takes an optional `replyTo`, so the host stores the link like an agent's `send_message replyTo` and the feed shows a native quote instead of a Markdown copy; a selected fragment still travels as a `>` quote.
- The session title in the chat toolbar is a plate hanging from the top edge of the panel, like a notch: the title is shown as written (no capitals, no letter spacing) in the app font, on an accent fill with smooth curved sides. Colours come from the new `--session-title-fill` / `--session-title-ink` tokens in both themes.
- An agent can close the pages it opened in the browser panel with the new `browser_close` tool, so it can free a slot at the limit of 5 pages instead of asking the human. Pages the human opened or moved into the panel cannot be closed this way. Closing works like the cross on a page tab: the active page moves to a neighbour, the last page removes the panel, and keyboard focus and the active tab do not change.
- An agent can close the sessions it created with `create_session`, and the sessions those created in turn, with `close_session` — without asking the human, once their work is accepted or no longer needed. Closing its own session still needs the human's consent. Sessions made by the human, by a colleague, or by a swarm, and swarm members, cannot be closed this way; the system insert, `read_guide` and the skill stub say so.
- **`get_map` fits in an agent's answer.** Without arguments it returns an overview of at most 48 KiB: short rows for sessions, rooms and plans, each list with its total and a cursor for the next page (`get_map {field: "sessions", cursor}`), with the calling session, its rooms and their plans first. A cursor that no longer matches the map answers `stale-cursor`. Reads of one session or room work as before. Before, a large workspace produced a map of 185–233 KB that Claude Code saved to a file instead of reading it. ([#144](https://github.com/Kalmbik61/Parley/pull/144))

### Fixed

- **Restart Host no longer hangs on a stuck host.** It waited for the old host's answer to `host.shutdown` with no deadline, so a host whose socket stayed open but silent kept the restart waiting forever. Now it waits for the old host to exit up to a deadline, then stops it with SIGTERM and SIGKILL after checking that the process is still a Parley host, and connects to a new host; if the old host still does not exit, Restart Host reports an error instead of starting a second one. ([#144](https://github.com/Kalmbik61/Parley/pull/144))
- Space on a focused button activates the button instead of jumping to the message field. ([#144](https://github.com/Kalmbik61/Parley/pull/144))

### What is not proven yet

- Restart Host on a really stuck host, an inline `get_map` in a large workspace and turn folding on long sessions are covered by tests only; they have not been checked live.

## 0.25.0

Agents can run a research swarm for large read-only tasks, links in Chat and room feeds open in the side browser, and a deleted worktree folder no longer hides a project's memory and backlog.

### Added

- **Research swarms.** For a big read-only task that does not fit one context (a whole-repository audit, a large document set, a web search) an agent can start a swarm with `create_swarm`. A queen session splits the task, adds drones that read slices and verifiers that recheck claims (`swarm_add`), and hands one summary back to whoever started the swarm. Swarm members only read; they are closed when they hand in or when the swarm ends. Swarms show in the sidebar, the queen's chat header, the workspace card and the island, with an animated honeycomb icon; the swarm row menu opens the queen, cancels the swarm or marks its result as seen. ([#133](https://github.com/Kalmbik61/Parley/pull/133))
- Swarms have their own limits in Settings: sessions per swarm (16), running sessions per swarm (8), agent-created swarms (6) and swarm sessions (64) per workspace, and a swarm lifetime (90 minutes, 0 = no limit). Swarm sessions do not use the workspace's new-session budget, but they share its running-session and launch limits. ([#133](https://github.com/Kalmbik61/Parley/pull/133))
- The built-in `research-swarm` skill tells the queen when a swarm is worth it, how to cut the task, what drones hand in, and how to verify and summarise. `create_swarm` and the queen's brief point to it, and both say that a narrow task is faster and cheaper with one agent. ([#135](https://github.com/Kalmbik61/Parley/pull/135))

### Changed

- Agents are told to keep implementation on standard-tier models (Executor) and to leave preparation, leading and review to strong ones; a strong model takes code only for a named reason. The rule is in the system insert, `read_guide` (topics `tools` and `lead`), the lead's brief, the Planner and Feature Lead prompts and the `PARLEY.md` template; a project's `PARLEY.md` can change it. ([#137](https://github.com/Kalmbik61/Parley/pull/137))
- A plain click on an http(s) link in a session's Chat or a room feed opens the page in that session's or room's browser panel: an address already open is reused, a closed panel opens, and the 5-page limit shows a toast. Views without a browser panel (mail, file previews) still open a tab. The link menu's Parley browser item does the same; the system browser and Copy link are unchanged. ([#134](https://github.com/Kalmbik61/Parley/pull/134))

### Fixed

- A git worktree whose folder was deleted (listed by `git worktree list` as `prunable`) no longer makes the whole project unavailable. Before, project memory, backlog and decisions were skipped, and every launch said "resolve memory.md conflicts" although memory.md was fine. When the project's Git repository really cannot be verified, the notice now says so instead of blaming memory.md. ([#138](https://github.com/Kalmbik61/Parley/pull/138))

### What is not proven yet

- `create_swarm` has not run a real task yet: both pilots emulated a swarm with ordinary sessions, so automatic closing, the "all handed in" letter and the swarm limits are covered by tests only.
- In the pilots, on a narrow task (one module, about 15 files) a single agent covered more and finished sooner at about the same cost. On a wide audit of Parley's code the swarm finished a little sooner (12 against 14 minutes), found somewhat more and cost less, but a larger share of its findings was false (15 % against 11 %), and its verifier passed three of the five false ones.

## 0.24.0

The assistant's voice can use the larger Qwen3-TTS 1.7B model, and sleeping sessions are marked with 💤 in the sidebar.

### Added

- **Qwen3-TTS 1.7B voice.** Settings → Assistant → Voice lists the 0.6B and 1.7B models, each with its own Download, Cancel, Delete and progress. The assistant speaks with the largest downloaded model; nothing downloads on its own. ([#132](https://github.com/Kalmbik61/Parley/pull/132))
- Sleeping sessions (no process; Resume wakes them) show 💤 in the sidebar instead of their last result's glyph, with an "Asleep" tooltip. The state word still says done, failed or asleep. ([#131](https://github.com/Kalmbik61/Parley/pull/131))

### Fixed

- A re-opened Settings window no longer keeps stale download progress and Cancel after a voice model finishes downloading or is removed. A model that finishes downloading mid-sentence takes over from the next sentence instead of cutting the current one. ([#132](https://github.com/Kalmbik61/Parley/pull/132))

### What is not proven yet

- How fast the 1.7B voice speaks on a real machine has not been measured.

## 0.23.0

The assistant gets hands: it sees every work, room and session, reads them for you and prepares a plan of actions you confirm with one click. Chat and rooms learn Reply quotes, code Copy and path links, the sidebar nests agent-created sessions under their creator, and default limits are higher.

### Added

- **The assistant acts on a plan you confirm.** Ask the assistant to start agents, rooms or sessions and it shows one card with the whole plan: which project, role, provider and model each new agent gets. Nothing runs until you click on the card (on the island or in Telegram); the plan then runs step by step and stops at the first failure, saying where it stopped. ([#128](https://github.com/Kalmbik61/Parley/pull/128))
  - The assistant sees every open work, room and session, finds them by the words you use (project names included, closed and archived ones too) and reads a room or a session's history page by page.
- **Reply to a message.** A Reply action next to Copy on a model answer in Chat and on an agent's message in a room puts a quote above the input. A selected fragment is quoted in full; otherwise the start of the message, up to 300 characters. ([#123](https://github.com/Kalmbik61/Parley/pull/123))
- **Chat links, code Copy and path links.** Code blocks have Copy, links open in Parley's browser with a link menu, and a file path becomes a link while Cmd/Ctrl is held over it. Mail letters render with the same Markdown as rooms. Codex prompts show their attachments as chips and thumbnails. ([#123](https://github.com/Kalmbik61/Parley/pull/123))
- The Chat/Terminal toolbar names the session the tab belongs to, as in the sidebar. ([#123](https://github.com/Kalmbik61/Parley/pull/123))
- **Sessions under their creator.** A session an agent starts with `create_session` sits under the creator's row in the sidebar, with tree lines. Only the sidebar reads this; mail, rights and limits are unchanged. ([#125](https://github.com/Kalmbik61/Parley/pull/125))
- Archived works show 💤 in the sidebar. ([#126](https://github.com/Kalmbik61/Parley/pull/126))

### Changed

- **Higher default limits.** A workspace now runs up to 24 live sessions (was 10), a room up to 12 (was 6), with 50 new sessions and 60 launches per hour. Message limits are unchanged. ([#127](https://github.com/Kalmbik61/Parley/pull/127), [#129](https://github.com/Kalmbik61/Parley/pull/129))
- On a display without a notch, the island's pill shows the assistant's speaking face while it speaks, without an orange focus ring around it. ([#122](https://github.com/Kalmbik61/Parley/pull/122))

### Fixed

- Custom providers and subscription accounts show their vendor logo on the island instead of the Parley icon. ([#120](https://github.com/Kalmbik61/Parley/pull/120))
- GLM sessions and custom providers with a key no longer stop on Claude Code's auto mode notice ("this session isn't eligible… ask your gateway to implement"). Their endpoints cannot run auto mode's server-side checks, so Parley starts them with `CLAUDE_CODE_AUTO_MODE_SERVER=0`: auto mode checks actions with Claude Code's own classifier requests on the provider's quota, as before, without holding the first action until someone presses Enter in the terminal. ([#121](https://github.com/Kalmbik61/Parley/pull/121))
- A start prompt given together with blocked tools reaches the model again instead of being read as more blocked tools. ([#124](https://github.com/Kalmbik61/Parley/pull/124))
- A message that starts with an absolute path is no longer taken for a slash command, so a Reply quote goes out with it; the link menu opens at the cursor. ([#123](https://github.com/Kalmbik61/Parley/pull/123))
- Autonomous mode outside a git repository is refused clearly: the project must be the repository's root, the room dialog hints at it, and a failed git check stops the plan with a reason instead of retrying silently. ([#130](https://github.com/Kalmbik61/Parley/pull/130))

### What is not proven yet

- The assistant's plans were checked with tests and E2E; a live run on real agents in the built app has not been done.

## 0.22.0

The largest release so far. Works move from `map.json` files into one SQLite database, and letters stop refreshing the whole window, so long works with busy rooms stay fast. A room can run its plan on its own in the new Autonomous mode. Agents take fewer turns: only urgent mail wakes them at once. The assistant speaks in a neural voice with a face, and the island answers agents' questions and plans, sits in the notch and plays its own sounds.

### Added

- **Autonomous rooms (stage 1).** A fourth room mode, Autonomous ("The engine runs attempts after Go; the human accepts the result"), next to Free, Checklist and Verified. After your Go the host's engine runs the plan without you: for each item it starts a worker attempt in an isolated clone, runs the checks frozen at Go on a clean checkout of the exact commit, has a verifier judge the criteria, and merges accepted attempts into an integration branch, where the checks run again. ([#110](https://github.com/Kalmbik61/Parley/pull/110))
  - The room shows every attempt as "Attempt N · status · check" (Starting, Running, Submitted, Checking, Accepted, Queued, Integrated, Returned, …). You accept the result at the end, as in a Verified room.
  - The engine is the only one who changes an autonomous plan and starts or closes its sessions. It stops on a spent budget, no progress, a stuck attempt, a host restart or a breach of the attempt's sandbox; the room then shows "Execution stopped" with the reason, and Continue resumes it.
- **The assistant speaks.** With "Speak answers" on (Settings → Assistant), answers are spoken by Qwen3-TTS 0.6B CustomVoice, run on your Mac by speech.cpp: speech is synthesized locally, and no text or audio leaves your Mac for the voice. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
  - Five voices: Serena (the default), Ryan, Aiden, Vivian and Ono Anna. Settings lists them with gender, languages and licence. The assistant speaks of itself in the gender of the voice; when you switch to a voice of another gender mid-conversation, its next answer follows.
  - The weights (one 1214 MB file for all five voices) are downloaded only when you press Download in Settings → Assistant, checked against their sha256, and can be cancelled or deleted, like the Whisper models. After a download, "Preparing voice…" shows until the voice is ready.
  - Speech streams sentence by sentence while the answer is still being written: the first sentence plays as soon as it is complete, and the next ones follow in order. Code blocks are not read aloud. The answer before a confirmation card is spoken too. Esc, Send or Cancel on the card, the speaker button on the island and a new question stop the voice at once. The model leaves memory after 15 minutes without speech and comes back by itself on the next answer.
  - The voice needs Apple Silicon and an answer language of Russian or English. On an Intel Mac, in another language, or when the voice is not downloaded, the answer is text only; a missing voice is named once on the island ("Voice "…" isn't downloaded — open Settings").
- **A face while it talks.** The assistant's swarm becomes a face: the mouth follows the real voice (open vowels, "i", "u" and closed lips), the face reacts to the intonation (eyes up on a question, a pulse on stressed words), and the mood can change from sentence to sentence. Reduce motion keeps a still face. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **Island sounds.** The island plays short cues synthesized on the fly, with no sound files: requests, questions and plans, Done, an assistant error, listening, speaking and a sent decision. Settings → Notifications → Island picks the palette (Soft by default, Crystal or Warm; picking one plays a sample) and the volume. "Interface sounds" (hover, open and close, an agent starting) are off by default. Requests follow "Sound when you're needed" and Done follows "Sound when an agent finishes"; thinking and tool steps are always silent. Many agents finishing at once give one sound, not a burst, and while the assistant speaks, interface cues stay quiet and the voice dips under a request. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **Swarm reactions and island motion.** The swarms react to events with one short movement: a hop for a permission or a plan, a nod for a question, a spin with sparks for Done, a shake for an error, a glint for an assistant tool step. Small swarms flash instead of moving. The island grows with a slight overshoot and shrinks without one. "Reduce motion" in Settings → Notifications → Island, like the macOS setting, stills the swarm and the island's shape changes; the sounds stay. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **The island in the notch.** On a MacBook with a notch the island is exactly the size of the notch when there is nothing to show. While agents work, a Done is unseen or the assistant is folded away or speaking, it becomes one capsule around the notch, with the swarm or the assistant's face on the left and the Done or working count on the right. It drops down below the notch only when you open it (a click, the hotkey or pulling the tab; the pointer alone does not open it) or when something needs you: a request, a card or the assistant. Displays without a notch, and an island moved to the left or right edge, keep the strip; moving to another display changes the shape at once. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **Questions answered on the island.** A question card from an agent shows all of its questions, one to four, page by page with Back and Next, with single or multiple choice, option descriptions and Other. Submit sends every answer at once, and a half-typed answer survives when you click elsewhere. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **Plans on the island.** A plan card shows the whole plan as plain text in a scrolling area that fits the island. Two buttons approve it, with edits auto-accepted or approved one by one; changing the plan is an explicit hand-off: "Change plan in terminal" opens the session's terminal. When a plan can only be approved in the terminal, the card says so. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **What an agent is doing.** Open a session row on the island to see its recent actions: the step running now and up to 20 earlier ones (read files, edit files, run command, search, delegate), each with its status and time. Only the opened row is refreshed, and only while the island is open. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **Subagents and rooms waiting for you.** A session row lists its active subagents (up to eight, with "+N more") and stays on the island while they run, even after its own Done is cleared. A room whose lead proposes a decision or a completion shows as "Waiting for you" with the live lead's name and an "Open room" button; you answer in the room itself. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **Everything pending from the keyboard.** A global shortcut, Control+Alt+I by default, opens the island on the first pending item: folder consents, then agent requests, then rooms waiting for you. Up and Down move between them, Control+Enter opens the selected one in Parley, Esc gives the keyboard back. Settings → Notifications → Island changes or turns off the shortcut and says when another app holds it. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- **Vendor logos.** Custom providers made from the Kimi, DeepSeek, MiniMax, Qwen and OpenRouter presets, and their tiles in "+ Add provider", show the vendor's mark instead of the Parley icon. Kimi and OpenRouter come from their official brand kits, DeepSeek, MiniMax and Qwen from LobeHub's icon set (MIT); sources are listed in NOTICE. ([#109](https://github.com/Kalmbik61/Parley/pull/109), [#119](https://github.com/Kalmbik61/Parley/pull/119))

### Changed

- **Works live in a database.** On its first start, 0.22.0 moves every workspace map into one SQLite database, `~/.parley/parley.db` (WAL), and checks each map against the file before switching. A write now changes only the rows it touches instead of reparsing and rewriting the whole map; letters, read marks and unread counts have their own tables, and texts of written plan and decision exports stay only in their files. A workspace that could not be moved keeps its file, is named in a notice in the window and is tried again on the next start. ([#113](https://github.com/Kalmbik61/Parley/pull/113))
- **Agents' Parley tools run in the host.** An agent's MCP server forwards Parley tool calls to the host over its agent channel instead of reading and rewriting the map itself; parsed maps are cached, and waiters for a lock queue instead of polling the lock file. With an older host the tools fall back to direct access. ([#108](https://github.com/Kalmbik61/Parley/pull/108))
- **A letter no longer refreshes everything.** Letters and read marks reach the window as small `rooms.mail` events, about 1.5 KB per letter, instead of a full refresh and a works snapshot of up to 1 MB. The room feed and Mail load by pages when you open them. On a test stand, 60 letters into a room of three caused 0 full refreshes instead of 60 and sent 88 KB to the window instead of 11 MB. ([#116](https://github.com/Kalmbik61/Parley/pull/116))
- **Agents take fewer turns.** A letter wakes an idle agent at once only when it is urgent: from you, addressed to it, a question or a decision, or an `@sNN` mention. A broadcast note waits for 30 seconds of quiet in the room (at most 120 seconds) and arrives in one batch with the next urgent letter. ([#118](https://github.com/Kalmbik61/Parley/pull/118))
  - `wait_for("inbox")` follows the same rule and marks the mail it returns as read; `get_map` no longer carries the provider catalog; the descriptions of Parley's tools are about half as long (10.2 KB → 5.6 KB), and agents are told to stay silent and wait once.
  - A Codex `wait_for` left behind at the end of a turn no longer takes mail meant for the next turn.
- **A tidier room screen.** Closed participants fold behind an "N closed" toggle. The interrupted banner has one chip per session with its workspace title, opens the session on click, explains what "interrupted" means and can be dismissed. The "History" button left the room header. The browser panel covers the room only in windows narrower than 560 px. ([#111](https://github.com/Kalmbik61/Parley/pull/111))
- Codex sessions show on the island like any other: working, waiting for you, Done with the last answer, in the counters and the work and room groups. A Codex request without a card on the island opens its terminal. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- A Done of a session you are already looking at (its chat or terminal visible in the focused Parley window) no longer pops the island out; it still appears in the list. ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- The island's request sound is the island's own cue instead of the system beep, and Done on the island sounds only with "Sound when an agent finishes". ([#115](https://github.com/Kalmbik61/Parley/pull/115))
- The assistant marks the mood of every sentence, not only the first one; the marks never reach the island, the history or Telegram. Its tone is calm by default: an idle home or something it can't do is a plain fact, sad and angry faces are kept for real failures and are softer than before, and coral is only for the assistant's own errors. ([#115](https://github.com/Kalmbik61/Parley/pull/115))

### Fixed

- After one wrong visibility reading the island could stay on screen while clicks went through it to the window below, and Esc and the shortcut did nothing until a restart. ([#106](https://github.com/Kalmbik61/Parley/pull/106))
- Taking a backlog item into a workspace whose map is larger than 1 MiB no longer fails with "An active target workspace is required". ([#107](https://github.com/Kalmbik61/Parley/pull/107))

### Updating

- The first start of 0.22.0 moves your works into `~/.parley/parley.db`. Each workspace's `map.json` is renamed to `map.v2.json` and `works-index.json` to `works-index.v2.json`; the database does not read them. Parley 0.21 and older do not read the database: to go back, quit Parley and rename the files back. Works changed after the update stay only in the database.
- Building from source needs Node.js 22.16 or newer. The app itself carries its own Node.js.

### Known issues

- The first spoken answer after installing or updating Parley can come as text: the voice engine compiles its shaders for about 15 seconds on its first start. Later answers speak.
- Telegram replies stay text only, and Ukrainian, Kazakh and Belarusian answers have no voice yet.

### What is not proven yet

- Autonomous rooms passed their tests with stub agents; the pilot on real agents was stopped and a full live cycle has not been run.
- The database move, `rooms.mail` and the quiet window were measured on test stands and in E2E; a long live run on real works with many rooms has not been done.

## 0.21.0

A second Claude Code account of yours as a provider, participants that say why they wait for you and come back after a usage limit, folder trust and three approval modes for Codex.

### Added

- **Stuck participants.** An agent that waits for you no longer drops out of the work unnoticed: Parley tells you why, tells the room, and brings the session back after a usage limit. ([#105](https://github.com/Kalmbik61/Parley/pull/105))
  - A session that needs you carries the reason: `approval`, `question`, `limit`, `sign-in` or `starting`. The participant strip and the sidebar rows show it as a label with a tooltip, and the delivery line of a letter to such a session says why it waits ("Not picked up yet by S03 (usage limit until 19:27)").
  - The "needs you" notification, the island and Telegram say the same thing, for example "Waiting for your approval: ls -la" or "Hit its Codex usage limit; resets at 19:27". The macOS banner is silent and the window plays its own sound for it. Settings → Notifications has "Sound when you're needed" and a new "Sound when an agent finishes", off by default.
  - The room feed gets a line when a participant gets stuck and when it is back. Parley also writes to the room lead and to the agents waiting for the stuck session: at once for a usage limit, a sign-in problem or a startup screen, and after 2 minutes for an approval or a question.
  - Agents see it too: `get_map` shows `stuck` on a session, `wait_for` ends with `state: "stuck"`, and `send_message` warns when the addressee is stuck.
  - After a usage limit resets, Parley types "Your usage limit has reset. Read your inbox first, then continue the task the limit interrupted." into the terminal of Codex and GLM sessions, at most twice in a row. Claude Code on a subscription continues by itself. When Parley cannot continue a session (unsent text in its terminal, an open menu, or the limit hit again twice), it tells you.
  - A Codex session stuck on a tool call nobody answered counts as waiting for your approval.
- **Accounts.** A second Claude Code account of yours is now a provider next to your regular Claude Code: its own name, its own sign-in, its own limits. Requires Claude Code **2.1.304 or newer**. ([#105](https://github.com/Kalmbik61/Parley/pull/105))
  - Settings → Providers → "+ Add provider" has a first tile, "Another Claude Code account" ("Your own subscription, signed in from Parley"; the Codex tile says it is coming soon). An account has a name (by default "Claude Code 2", "Claude Code 3", …, saved with the account), its own folder `~/.parley/providers/custom-claude-N/` with its own sign-in, history and memory, and "Bring from Claude Code", which links your `CLAUDE.md`, skills and agents and is on by default. The form has Save, Sign in / Cancel, Sign out and Delete, with "Also delete its folder". Deleting an account signs it out first. The folder of an account with running sessions is not deleted: stop them first.
  - Sign in runs `claude auth login` in a small terminal inside Settings: the browser opens, you sign in with the other account and paste the code into that terminal. Parley asks `claude auth status` for the state and never reads the keychain or any credential file. Your regular Claude Code sign-in is untouched: the keychain entry of an account is separate, per folder.
  - An account is a full provider: sessions, rooms, Chat, roles, the assistant and `create_session` for agents all work with it. It has its own limits segment in the status bar; click it for a card with the state, the limits, Sign in and Open in Settings. An account that is not signed in is dimmed and refuses to launch ("… is not signed in: open Settings → Providers and press Sign in").
  - The launch environment of an account session has no API key and no inherited OAuth variables: `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_*` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` are removed, and `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` is not set.
  - Agents see accounts too. `get_map` takes the provider rows from the host: availability, sign-in state and limits (the five-hour and weekly windows) per provider, and `create_session` describes accounts. When a participant hits a usage limit, the letter to the lead lists the other signed-in accounts of the same CLI (the regular Claude Code and your accounts; providers with a key, such as GLM or Kimi, are not listed), and the lead asks you before starting a replacement.
  - `parley work session create --provider <account>` is refused, like for providers with a key, because the launch needs the account's folder.
- **Folder trust for agents.** Codex sessions start in a project folder only after you trust the folder for agents. New work asks in the composer once you pick the folder. When a Codex launch comes from somewhere else (an agent's `create_session`, an auto-launch, a letter waking a sleeping session, a project from an earlier version), the launch is held before anything is created and the same question arrives as a card on the island and, if Telegram is linked, in Telegram, with Trust and Deny; an answer in any one place closes the others. Trust continues every held launch of that folder; Deny closes a new session as failed and tells the agent that created it. Settings → Projects lists the trusted folders, and Revoke applies from the next launch. The consent lives in Parley's own `trust.json` and goes to Codex as a launch flag, so Codex no longer shows its own trust screen in these sessions, and Parley never writes to `~/.codex`. Claude Code and GLM launches are not held. ([#104](https://github.com/Kalmbik61/Parley/pull/104))
- `create_session` answers at once with `held: folder-trust` when the Codex launch waits for that consent, instead of waiting for the session to start; the agent is told the session starts by itself after you trust the folder. In the window such a session reads "waiting for folder trust". ([#104](https://github.com/Kalmbik61/Parley/pull/104))

### Changed

- The macOS banner of an agent that finished no longer plays a system sound unless "Sound when an agent finishes" is on. Banners that ask for you are silent; the window plays its own sound instead. ([#105](https://github.com/Kalmbik61/Parley/pull/105))
- **Codex approvals have three modes.** Settings → Agents offers Auto-review (the default: Codex's own reviewer decides, nothing for you to answer, no hooks), Ask in Parley (cards on the island, in Telegram and in the window; Codex asks once to trust Parley's hooks) and Ask in the terminal. They replace the "Answer Codex approvals in Parley" checkbox. A saved `codexApprovals` and `PARLEY_CODEX_APPROVALS` are still read while the new `codexWriteApprovals` / `PARLEY_CODEX_WRITE_APPROVALS` is not set: on becomes Ask in Parley, off becomes Ask in the terminal. Auto-review needs Codex 0.162.0 or newer; on an older Codex (or one whose version Parley could not read) the sessions start in Ask in the terminal, and a known old version is reported once with a notice. ([#104](https://github.com/Kalmbik61/Parley/pull/104))
- **A policy per role for Codex.** Read-only roles run with `approval_policy="never"` and `sandbox_mode="read-only"`: Codex asks nothing, and the sandbox rejects writes. Writing roles and sessions without a role get an explicit `workspace-write` sandbox and the approval mode above. A resumed session gets the same flags, and `-a on-request` is gone from the command line. A role from the project's `.codex/agents` keeps its own sandbox. ([#104](https://github.com/Kalmbik61/Parley/pull/104))
- **A shorter tool list and call examples for Codex.** `remember`, `memory_read` and `search_history` are hidden from Codex sessions, and the policy no longer mentions them; Claude Code and GLM keep them. The session layer gains a short block of examples of how Codex code mode calls Parley's tools (`tools.mcp__parley__get_map({})` and four more) and a rule: call `report` once at the end, then end the turn instead of polling `get_map` or `check_inbox`. ([#104](https://github.com/Kalmbik61/Parley/pull/104))
- Claude Code sessions no longer ask before `browser_evaluate`, `browser_cookies` and `browser_storage`: Parley allows them in advance like every other browser tool. Before, the three sat in `permissions.ask`, which Claude Code treats as stronger than any `allow`, so the prompt came back on every call even after "don't ask again". Codex sessions already called them without approval. ([#103](https://github.com/Kalmbik61/Parley/pull/103))

## 0.20.0

Create a workspace without agents, start several sessions side by side without a room, and dictate the note when you return a room decision for rework.

### Added

- **A workspace without agents.** New workspace now opens with no agents, and Create workspace makes an empty workspace. "Add agent" adds the same rows as New session or room (provider, role, model, effort). One agent starts a session. With two or more, "Put them in a room" (on by default) creates a room with a lead and posts your first prompt to the room; turned off, it starts separate sessions that each get the prompt as their task. ([#101](https://github.com/Kalmbik61/Parley/pull/101))
- **Separate sessions without a room.** New session or room has the same switch: turn it off to add several sessions side by side to a workspace. Recipes and the room mode apply only to rooms. ([#101](https://github.com/Kalmbik61/Parley/pull/101))
- **Dictate the rework note.** The note of "Return for rework" on a room decision has a mic button and takes ⌘⇧M; "Send to lead" waits until the dictation lands in the note. ([#101](https://github.com/Kalmbik61/Parley/pull/101))

### Changed

- Messages you send from Chat while a turn is running wait in the window until the turn ends, by itself or by Stop, and then go out in order. A waiting message has "Send now" and a remove button. ([#99](https://github.com/Kalmbik61/Parley/pull/99))
- Built-in roles: the Feature Lead creates new sessions itself with `create_session`, the Critic checks decisions as well as plans, the Reviewer checks whether tests cover the change, and the Debugger adds a regression test when the failure can be reproduced. ([#99](https://github.com/Kalmbik61/Parley/pull/99), [#100](https://github.com/Kalmbik61/Parley/pull/100))
- The README is shorter. ([#98](https://github.com/Kalmbik61/Parley/pull/98))

### Fixed

- After Stop, a message sent from Chat during the turn no longer hangs as "Queued". ([#99](https://github.com/Kalmbik61/Parley/pull/99))
- Enter or Send while dictating finishes the dictation instead of sending the text typed so far; the transcript lands in the field and the next Enter sends it. This covers Chat, rooms and the first prompt of New workspace. ([#99](https://github.com/Kalmbik61/Parley/pull/99))
- The "Return for rework" form and its note survive switching away from the room tab. ([#99](https://github.com/Kalmbik61/Parley/pull/99))

## 0.19.0

Agents drive their browser panels on any site, Codex no longer asks before Parley's own tools, and typing anywhere in the window goes to the open Chat or room.

### Added

- **Agents drive their browser panels.** An agent opens pages, waits for them to load, navigates (address, back, forward, reload), reads the accessibility tree with `eN` references, clicks, double-clicks, hovers, types, presses keys, scrolls, selects, checks, drags, waits for text, resizes the page and screenshots a page or one element. It works only in the browser panel of its own chat and of the rooms it belongs to; your own browser tabs stay closed to it. ([#95](https://github.com/Kalmbik61/Parley/pull/95))
- **Any site.** Agents act and read on any `http(s)` page of their panels, not only on `localhost`. Secrets in addresses, the console, the network log and form fields are still masked as `<redacted>`. ([#95](https://github.com/Kalmbik61/Parley/pull/95))
- **Scripts, cookies and storage with approval in Claude Code.** `browser_evaluate` runs JavaScript in the page, and `browser_cookies` and `browser_storage` read and change cookies and storage; in Claude Code each call waits for your approval (except in bypassPermissions mode), so an agent led astray by a page cannot read your session tokens without a question. Codex sessions call them without approval, like all of Parley's tools. ([#95](https://github.com/Kalmbik61/Parley/pull/95), [#97](https://github.com/Kalmbik61/Parley/pull/97))
- **Files.** Agents upload files into file fields (never from secret locations such as `~/.ssh`, keychains or `.env` files) and receive downloads in a folder of their session, kept for seven days. ([#95](https://github.com/Kalmbik61/Parley/pull/95))
- **Cookies and storage.** Agents read and change (in Claude Code, after your approval) the cookies and the `localStorage` / `sessionStorage` of the page they are on. The browser's cookies are shared with you, so an agent on a site where you are signed in acts as you. ([#95](https://github.com/Kalmbik61/Parley/pull/95))
- **Badge with Stop.** While an agent works, the page row shows its badge with a Stop button, the page frame is highlighted and a dot marks the click. Stop, "Pause agents" and the switch in Settings interrupt an operation that is already running. ([#95](https://github.com/Kalmbik61/Parley/pull/95))
- **`parley-browser` skill.** A built-in skill that explains these tools to Claude, GLM and Codex sessions. ([#95](https://github.com/Kalmbik61/Parley/pull/95))
- **Type anywhere to write a message.** With a Chat or a room open, a printable key pressed outside any field focuses its message box and the character lands there, as in Telegram. Shortcuts, the terminal, the editor, other fields, open dialogs and the palette are left alone. ([#96](https://github.com/Kalmbik61/Parley/pull/96))

### Changed

- In Claude Code, every browser tool is allowed in advance except `browser_evaluate`, `browser_cookies` and `browser_storage`, which always ask. ([#95](https://github.com/Kalmbik61/Parley/pull/95))
- Codex sessions no longer ask before calling Parley's own tools (for example `create_session`, `close_session` and the browser tools). ([#97](https://github.com/Kalmbik61/Parley/pull/97))
- httpOnly cookie values are never shown to agents. ([#95](https://github.com/Kalmbik61/Parley/pull/95))

### Fixed

- **Annotate outlines the element under the pointer.** With Annotate on, hovering the page draws an amber frame around the element a click would pin, as Select does; before, the frame showed up only after the click. It hides over a pin's number (a click there edits it), while you drag a region, while a comment is open, and when the pointer leaves the page, so it never ends up in the screenshot that goes to the chat. ([#94](https://github.com/Kalmbik61/Parley/pull/94))
- **Accepting a room decision from Telegram or the assistant works when the decision carries a plan.** Before, Accept on a plan amendment or a completion ended as "Revised" while the decision stayed open in Parley. ([#92](https://github.com/Kalmbik61/Parley/pull/92))
- **The island takes the keyboard on the first touch.** When the island opened for a reminder or a Telegram turn, typing into its field and Esc did nothing after Send or a cancelled dictation until you reopened it with the hotkey. ([#93](https://github.com/Kalmbik61/Parley/pull/93))

## 0.18.0

Control Parley from the island assistant and from Telegram. The assistant proposes rooms, answers to agent requests, room decisions and reminders, and you confirm each one on the island; a Telegram bot brings the same cards with buttons, the notifications and the assistant to your phone.

### Added

- **The assistant can propose more than a letter.** Ask it to create a room, to answer an agent's permission, question or plan, or to accept or return a room lead's decision: it shows a card on the island and you press Create, Allow, Deny, Answer, Accept plan or Return. Nothing happens without that press; a card that was already answered elsewhere says so. ([#89](https://github.com/Kalmbik61/Parley/pull/89))
- **Reminders held by the host.** "Check the room in five minutes", "at 15:30" or "every ten minutes": the host fires the check and the island opens with the answer, also after a host restart. ([#89](https://github.com/Kalmbik61/Parley/pull/89))
- **Telegram.** Settings → Notifications → Telegram: paste a bot token from @BotFather, link your Telegram with a code or QR born on your Mac, and switch on what you want: requests that need you as cards with Allow / Deny / Answer buttons, finished turns, letters and mentions (reply to a letter to answer it), assistant cards. Text and voice messages go to the assistant; audio is transcribed on your Mac by the same Whisper engine. One bot for one owner and one Mac, strangers get no reply, and everything still passes through you. ([#90](https://github.com/Kalmbik61/Parley/pull/90))

### Fixed

- **Opening a PDF in the built-in browser no longer crashes the app.** The viewer's subframe is allowed by the browser guard. ([#88](https://github.com/Kalmbik61/Parley/pull/88))

## 0.17.0

Connect your own Anthropic-compatible provider (Kimi, MiniMax, Qwen, DeepSeek, OpenRouter, or any address) as a Claude Code session with its own address, key and models. Your regular Claude Code is not affected: its sign-in, settings and history stay where they were.

### Added

- **Own providers.** Settings → Providers and the "+ Add provider" button in the status bar add a provider from a preset or from your own address, with a name, a key, four model slots (or one model for all), and a "Check" that sends a short test message. Each provider gets its own folder, `~/.parley/providers/<id>/`, with its own sign-in, history and memory. The key is kept in Parley's secrets file and reaches only the process of the provider's session. Requires Claude Code **2.1.302 or newer**.
- **Bring from Claude Code.** An option that links your `CLAUDE.md`, skills and agents into a provider's folder. These are links: editing them in a provider's session changes the originals your regular Claude sessions use. To change something only for one provider, ask its agent to make a copy first; the agent asks whether a change is for both or only for this provider. MCP servers are not shared: each provider has its own.

## 0.16.1

Agents can create ordinary sessions in their workspace again, and Chat recovers after a failed CLI version check.

### Added

- **Agents can create and launch peer sessions with `create_session`.** Choose Claude, Codex, GLM, or another available provider in the current workspace. New sessions have no parent and inherit no room membership; a room lead can invite them separately. Existing creation and launch limits still apply. ([#84](https://github.com/Kalmbik61/Parley/pull/84))

### Fixed

- **Chat no longer stays disabled after a failed CLI version check.** Unknown versions are checked again, explicit refresh updates known versions, and the disabled Chat tooltip explains whether the version is unknown, too old, or unsupported by the host. ([#84](https://github.com/Kalmbik61/Parley/pull/84))

### Changed

- Agents can publish personal execution steps directly to Parley, including when native planning tools or Chat are unavailable. Room cards always offer a Plan entry point, and the Agents panel explains when steps have not been published yet.
- Personal plan updates do not send messages or wake the Feature Lead. Room leads and Feature Leads are instructed to consolidate milestone reports, escalate actionable blockers and decisions, and skip routine step-by-step notifications.

## 0.16.0

Agent plans are now visible in room cards and the Agents tab. Feature Lead and agent-owned rooms let agents coordinate existing sessions, while Codex operations that need attention are easier to find.

### Changed

- **Agents coordinate existing sessions instead of creating child sessions.** The `spawn_session` tool and automatic launch of parent-linked pending sessions have been removed. Create new sessions through the window or CLI, then invite them to a room. Integrations using `create_room` must now provide nonempty working members and an explicit lead among them.

### Added

- **Agent-authored plans appear in room participant cards and the Agents tab.** See the current or next step, confirmed progress and descriptions, and open a participant's plan without leaving the room. Claude task IDs also restore subagent steps; incomplete histories are marked explicitly. Large plans retain their full progress counts and current step.
- **Feature Lead coordinates a feature through rooms.** The new built-in role plans work, coordinates participants and checks the result. An agent can own a room without joining its working members; ownership and room leadership are shown separately in the sidebar.

### Fixed

- **Codex operations that stop producing output surface as needing attention.** A long-running code operation no longer leaves the session looking indefinitely busy when it may need approval.
- **Codex terminal requests remain reachable from the island.** When a waiting request cannot be shown as an interactive card, the island provides a way to open the session's terminal.

## 0.15.2

The host does far less work while agents run: it reads only what agents append to their logs, and the island and notifications no longer download whole chats. The assistant on the island shows what you send at once, queues the messages you send while it answers instead of cancelling the answer, can address agents in a room with a mention, and its Send button shows that it is sending.

### Added

- **The assistant can address agents in a room.** When it passes your message to a room, it can mention the agents it is for: the card shows them as `@` chips, and the letter goes to the room addressed to them, the way an `@` mention you type does. It can still write to an agent's own chat instead; which way it goes depends on how you ask.

### Fixed

- **The host no longer re-reads whole agent transcripts while agents work.** Each time an agent wrote to its log, the host parsed the entire file again, along with every subagent log of the session; with a dozen busy agents this took about 60 % of the host's CPU time. The host now reads only what was appended since the last read: on a 160 MB transcript an update costs about 4 ms of CPU instead of about 500 ms.
- **The island and notifications no longer download the whole chat of a session.** To show a waiting request or the last answer, the window asked the host for the entire chat of the session (up to 4 MB) every time a session started waiting or finished a turn. In two hours with 18 sessions that came to about 530 MB, and the window's other requests queued behind it for up to a minute and a half. They now get only the waiting requests and the last answer.
- **What you send to the assistant shows up right away.** The island used to wait for the host before showing your question, and under load that took seconds. Now the question appears at once with "Sending…".
- **Messages sent while the assistant is answering wait their turn.** Each new message used to cancel the answer in progress, so quick messages in a row left only the last one answered. Now they wait under the answer as grey "Queued" items (× removes one) and go to the assistant together as one message when it finishes. The earlier exchange stays on the island above, dimmed. Dictating with the mic button no longer stops the answer either; the shortcut still interrupts it, as before.
- **The Send button on the assistant's card shows that it is sending.** It spins, and both buttons stay disabled until the message is delivered or fails.

## 0.15.1

Parley stays responsive with many agents at work: the host stops re-reading work maps and agent logs over and over, and agent sessions no longer run your own status line. A process that crashes holding the works index lock no longer leaves Parley unable to save, the window says why a session did not start, and the assistant's answer stays on the island until you close it.

### Changed

- **Agent sessions no longer run your own Claude Code status line.** Claude Code runs the status line command after every model response; in a room with six busy agents a custom one (for example a HUD that calls git, node and jq) ran about once a second and kept 15–20 % of a CPU core busy. Sessions started by Parley now show Parley's short line (model and context use) in their terminal. Your status line in your own terminal is unchanged.
- **The host keeps 1,000 lines of each terminal instead of 5,000.** The host holds a copy of every session's terminal in memory and sends all of it when the window opens the session; with 20–30 sessions the deeper history could take hundreds of megabytes. When you open a session, the terminal now starts with its last 1,000 lines; while it stays open the window keeps up to 5,000 as before. The chat view is not affected.

### Fixed

- **A long answer from the assistant no longer runs off the island.** The question, the answer and the
  confirmation card scroll inside the island, while the swarm, the input field and the hints stay in place.
  While a card waits, the view keeps it and its **Send** button in sight. A long question shows two lines;
  hover it for the whole text.
- **Parley no longer stays stuck when a process dies holding the works index lock.** A lock whose owner is gone is now taken over automatically; a lock left behind by an older version is taken over after 10 seconds. Before, a crashed process could leave Parley unable to save any work until the lock file was deleted by hand. Several processes waiting on the same dead lock no longer race to take it over, and a lock that times out now says who holds it (the owner's pid, whether it is alive, and for how long).
- **The window says why a session did not start.** When the work or room session limit or the hourly starts limit is reached, resuming a session, creating one, creating a room or dropping a session into a room now names the limit (for example "6 of 6 sessions are already running in this room") and what to do about it, including the Settings value to raise. Before, most of these showed only "conflicting state" or nothing at all.
- **Session liveness checks work when Parley or its CLI runs under a non-English locale.**
- **Deleting a work no longer removes its folder when the index is busy.** The folder is now deleted only once the index lock is taken, so a failed delete leaves the work intact.
- **Parley stays responsive with many agents running.** The host now re-reads work maps once per change instead of a dozen times (one watcher on the Parley home, overlapping reads collapsed into one repeat, unchanged maps are not parsed again). Role chips share one read of the Codex configuration instead of starting Codex for each of them (role files are still read fresh). A transcript update recomputes only the session it belongs to, and a live transcript is re-indexed at most every two seconds instead of after every append.
- **The room usage chip no longer loads the host.** It refreshes once a minute (or on Refresh), and the host reads only what was appended to the agents' logs since the last request instead of the whole file. Role chips now share one request per working directory instead of one per session.
- **A burst of terminal output no longer becomes one huge message.** Printing a large file or a log dump used to be sent to the window as a single message, which could approach the protocol's 8 MiB frame limit; output is now sent in pieces of at most 256 KiB.
- **The assistant's answer stays on the island until you close it.** It used to close by itself 8 seconds after the answer unless the pointer was over the island, often while you were still reading. Now it stays until you press Esc or the shortcut, click the ⌃ arrow, swipe the island up or click elsewhere.

## 0.15.0

Parley gets an assistant that lives on the island and a browser that lives next to every chat and room. Agents can open pages in that browser and read it, the sessions Parley starts run leaner, and the window, the assistant and the agents' brief now agree on what state a session is in.

### Added

- **Assistant on the island.** Press ⌥Space from any app, or click the dot on the island, and ask about your agents, works and rooms: who is working, who needs you, what a room is up to. Speak or type; the answer streams onto the island. Ask it to tell a room or an agent something and it prepares a card. Nothing is sent until you confirm; the message then shows as "You (via assistant)" in the room or in Chat. An agent that is asleep can take a message too: the card says it will be woken, and the session resumes with your text as its first turn.
  - Off by default. Settings → Assistant: turn it on, pick the provider and model (Claude, GLM or Codex, on your subscription; each question is a short run of that CLI, not an API call), the answer language (any Whisper language or the system one) and the shortcut (click the field, press the keys).
  - Voice goes through the same local Whisper as dictation in chats, so audio never leaves your Mac. The mic button puts the transcript into the field; the shortcut sends it as soon as you stop talking. The hint under the field shows your shortcut and Esc to close.
  - The swarm: a cloud of souls at rest, a sphere while it thinks, an arc while a tool runs, a stream while it answers, an amber ring while a card waits, coral on an error, grey while the host is away. The pill shows a small swarm while the assistant is busy. Reduced motion is honored.
  - It sees all your open works and rooms, keeps one conversation (forgotten after 15 minutes of silence or with **New conversation**) and never acts on its own: it reads and proposes, you decide.

- **A browser next to every Chat and room.** The **Browser** button opens a panel beside the view with its own pages (up to five), Console | Network, device sizes, Select and Annotate; what you pick or annotate goes to the chat or room the panel belongs to. Pages survive a window restart, and in a narrow window the panel covers the view with a **Back** button. A regular browser tab moves there with **⋯ → Move to browser of…**.
  - **Agents can open a page for you.** An agent puts a localhost page into the browser of its own chat or room. If the view is off screen, a toast says "S02 opened localhost:5173" with a **Show** button. It never changes your active tab or workspace, never takes the keyboard focus, and the same address is not opened twice.
  - **Agents can read it.** Claude, GLM and Codex list the pages of their own chat and rooms, read the console errors and failed requests of the current page, and take screenshots, also at another size such as 375×812 (the page shows "Agent capture 375×812" for a moment, then your size comes back). Your own browser tabs are never visible to agents. Secrets are masked as `<redacted>` by the shape of the value (`Bearer …`, JWT, `password=…`, `api_key=…`, and `sid`, `sig`, `jwt`, `pwd`, `xsrf`, `code` in a URL); a request in detail stays under 20 KB, similar console entries are folded, and `after` returns only what is new since the last read. Agents that run with Parley's own settings do not ask before opening or reading.
  - **Pause and the switch.** **⋯ → Pause agents** in a panel page stops all agents in that panel (**Resume agents** lifts it); Settings → Browser → "Let agents use the browser" turns access off for everyone. Sessions started before the update get the tools after a restart.

- **Lean agent sessions.** Agents that Parley starts for rooms and through `spawn_session` run without your plugins, other MCP servers and auto-memory: about a third less context on every turn of Claude Code (measured on one machine; Codex was not measured). Parley's own tools and hooks, your skills and the project's `CLAUDE.md` stay. It applies to sessions created after you update; turn it off in Settings → Agents ("Lean agent sessions") or with `PARLEY_LEAN_AGENTS=0`. A session from the New session dialog is lean only if you tick "Lean session".
- **Numbers for a "Parley feels slow" report.** The host status line and the diagnostics archive carry per-window counters since the previous status line: map re-reads and their time, bytes of map JSON parsed, terminal output received (chunks and bytes), and session recomputes of the wake and activity services.

### Changed

- **One table of session states.** The window, the assistant and the agents' brief take the session state from one shared module, so they use the same words ("working", "needs you", "asleep"…), and a session you just resumed is never reported as off.
- **Sessions started by another session hang off their parent in the sidebar.** A thin line runs from the parent's status dot to each child, and the indent grows per level. A child whose parent row is hidden under "N more closed" has no line.
- **Agents get clear rules for room correspondence.** A letter stays under 1200 characters, documents and file edits go into a file with only its path in the letter, earlier messages are not quoted (`replyTo` instead), `read_room` is for when the history is really needed, and the room map is read through the tools, not `map.json`.
- **The built-in minimal-development skill asks for more care around a change.** Before editing, an agent lists what the change must reach and what it could break; a deliberate shortcut is marked with a `shortcut: <the limit>, <when to replace it>` comment; new non-trivial logic gets a small test; the final report names what was skipped and any risk. Installed copies update on the next agent launch; a copy you edited is left alone.
- **Notification toggles start with a capital letter.** Settings → Notifications now reads "Needs you", "Finished", "Mail and mentions to you", "Sound", "Island with requests at the top of the screen".

### Fixed

- **Screenshots from an agent show the real page.** A screenshot at another size, or of a page wider than the panel, used to come back as a repeated tile; the window now sets the page to the requested size for the moment. A full-page screenshot takes the first three viewport heights and says so; images stay under 3.5 MB. A timed-out or repeated screenshot no longer leaves your page in the agent's size, and a second request waits for the first.
- **Pause really pauses.** An agent cannot open a page in a paused panel, and a cancelled window navigation no longer makes agents forget the pause. Agent screenshots in `drops/` are cleaned up hourly.
- **Oversized letters no longer slip through `send_message`.** The 4096-character limit was only declared in the tool schema, so letters of 54 KB went through; the server now enforces it, and a letter above 1200 characters comes back with a warning to shorten it. Letters are never truncated, and letters sent from the window are not affected.

## 0.14.0

Parley can now package what it knows about its own slowness into one file, so a report about a slow window comes with evidence. Quitting the app now stops the host and its sessions, after a question, and two Codex problems are fixed: sessions that froze until Parley was restarted, and compaction that looked stuck.

### Added

- **Diagnostics in the status bar.** One click saves a zip with host logs, a process list, request timings and an optional 20-second CPU profile of the host — attach it to an issue when Parley feels slow. The host journal now records where delays happen: session readiness, Chat sends, room mail delivery and the first reply.

### Changed

- **Quitting Parley stops the host and its sessions.** Closing the window still leaves the agents
  working. Quit (⌘Q, or Quit in the Dock menu) now asks "Quit Parley?" with the number of running
  sessions and stops the host together with them; with no live sessions it quits without a question.
  A host that does not answer within 10 seconds is stopped by its pid, and a system restart or
  shutdown stops it at once, without asking. The interrupted sessions do not restart on their own:
  the next launch lists them so you can bring them back. Updating gets simpler too: after ⌘Q the
  host is gone, so the new app does not need "Restart host…" unless you only closed the window.

### Fixed

- **Compacting a Codex agent finishes on time.** The context chip stayed on "…" after Codex had already
  compacted, and five minutes later a false "compaction didn't go through" followed. Parley now reads the end
  of the Codex log itself while compaction runs, and a long compaction of a big context is not counted as failed
  before 15 minutes. The context percentage of Codex agents stays current too.
- **Codex sessions no longer freeze until Parley is restarted.** On macOS the file system does not report
  appended lines of the logs Codex keeps open, so activity, token usage and subagents of a Codex session stopped
  updating. Parley now re-reads the logs of running Codex sessions itself instead of waiting for those events.

## 0.13.1

Chat gets Copy and Send again under messages, ↑ and ↓ through your past messages, and a send queue that keeps your messages in order in Chat and rooms. The host log now shows where time goes when starting a session or opening Chat is slow.

### Added

- **Copy and Send again under Chat messages.** Hover over your message to copy it or send it again right
  away; every piece of the model's answer has Copy too. In an empty Chat field, ↑ and ↓ go through the
  messages you sent in this session.
- **Messages wait their turn.** What you send to a busy Chat or room shows up in the feed right away,
  greyed out, and goes out strictly one at a time. Chat retries by itself while the agent is busy or
  waiting for a permission. A message that could not be sent is marked **Not sent**, with **Retry** and
  **×**; the ones after it wait, marked **Waiting**. The queue lives in the window: it survives switching
  tabs and views, but not closing the window.

### Changed

- **The host log shows where time goes.** Starting a new session and opening Chat can take several
  seconds on a busy machine. To find out why, Parley's host now writes to `~/.parley/host/host.log`
  how long each step of creating and starting a session took, every Chat feed snapshot (its size and
  how long it took to build), every request that took over a second, and, once a minute, how far the
  host fell behind when it was busy for 250 ms or more. Nothing else changes; the log holds no prompts,
  keys or command lines.

## 0.13.0

Rooms now show how many tokens they used and how full each agent's context is, and you can compact an agent's context right from the room. Chat no longer gets stuck on "Working…" after the agent has answered.

### Added

- **See how many tokens a room used.** The room header has a chip with the room's input and output
  tokens (`↑1.2M ↓84k`); click it for the breakdown by provider and by session, counted from the moment
  each member joined the room until they left. **Copy** puts the table on the clipboard as Markdown.
  Chat shows the same chip with its session's tokens over its whole life. These are tokens, not money
  or a share of your plan limit — the limits stay at the bottom of the window; a number a provider does
  not report shows as `?`, and an incomplete total starts with `≥`.
- **See how full each agent's context is, and compact it on your terms.** Every room participant card shows
  how much of the model's context window the agent has used (amber from 60 %, red from 85 %), and the room
  header shows the fullest one as **Ctx 82%**. Click a chip to compact that agent with focus instructions
  prefilled from the room's title — edit them if you like — or use **Compact all** for the whole room. An agent
  that is busy compacts as soon as its turn ends (⏳); Parley holds room messages for it until compaction is
  done. Chat shows the same chip for its session. Codex compacts without focus instructions.

### Changed

- **Clear on the island marks the finished sessions as seen.** The quiet **Clear** under the list
  used to hide the "Done" rows on the island only, so the green "unseen" dot stayed in the Parley
  sidebar. Now it also marks those sessions as seen, as if you had looked at them: the dot goes
  away and the "✅ N" tab disappears. A row that was already seen in Parley is only hidden.

### Fixed

- **Chat no longer gets stuck on "Working…" when the agent has already answered.** Sometimes Chat
  (and the agents panel in a room) stopped taking updates: the answer was already in the terminal,
  and it showed up in Chat only after switching to the terminal and back. Two leaks are fixed. The
  host no longer drops the window's feed subscription when its socket buffer is full — that happened
  right after large feed snapshots of long sessions (up to 4 MB) — and the window no longer discards
  an update that arrives just before the snapshot it is waiting for.
- **Clear stays in place under a long Done list on the island.** Clear was inside the scrolling
  list and scrolled away with it; it now stands under the list.

## 0.12.1

After a restart, accepting a room's decision no longer hangs for half a minute: Parley's host now comes up in a few seconds, and the window shows what it is waiting for — a spinner in the pressed button and on messages that are being delivered.

### Changed

- **Waiting is visible.** While the answer to a decision is on its way, the pressed button (Accept or Send to lead) shows a spinner; if Parley is still starting, the card says "Parley is still starting — your answer goes through once it is ready". Under a message, recipients that Parley is delivering it to by itself — waking the session or after typing the pointer — show "Delivering to S01 (resuming)…" with a spinner; the ones that need you keep "▤ Not picked up yet by …".

### Fixed

- **Accept answers right after a restart.** After Parley was reopened, the host put every session whose process had ended to sleep one by one, and its own writes kept starting overlapping passes of the same check; until they finished, Accept and Return for rework on a decision waited — up to half a minute on a busy machine. Sleeping sessions of a workspace are now recorded in one write and the passes run one at a time: on a copy of real workspaces (9 workspaces, 38 sessions) the start went from 15–18 s to about 3 s, and the "invalid transition sleeping → sleeping" errors in the host log are gone. Sessions also wake on an accepted decision sooner.

## 0.12.0

The Island at the top of the screen — in the notch on a MacBook — answers permission requests and shows which agents are working and what they just finished. Browser pages send their context to chat, your messages in rooms sit on the right, and "needs you" notifications say what is asked.

### Added

- **Page context in chat.** The bar above a browser page has "To: S02 ▾" — the session or room
  where page context goes. ⌖ Select (⌘⇧C) adds the clicked element with its role, React
  component and source, styles, HTML and a screenshot; ⇧-click keeps selecting. ✎ Annotate
  (⌘⌥A) puts numbered pins on elements and dashed frames on areas, each with your comment, and
  the tray adds up to 20 of them as one file with one screenshot. "Add to chat" on a console
  line or a request and "Add errors to chat" in the panel header add those too. Each is a
  Markdown file in `~/.parley/desktop/drops/context` with secrets replaced by `<redacted>`; it
  becomes a chip above the Chat or room field, or one line in a terminal session's input
  without Enter. A toast offers "Open" and "Undo". Nothing is sent by itself.
- **Island.** A black panel at the top of the screen (in the notch on a MacBook) shows how many agents
  are working and waiting ("N working · M waiting"); hover or click it for the list of active
  workspaces and rooms, and a click on a row opens it in Parley. A permission request, a simple
  question (one question, one choice, up to four options) or a plan opens a card by itself: Allow,
  Always (when the agent offers rules) and Deny, or the answer as a button; a plan and a complex
  question have "Open in Parley". With several requests the card shows "1 of N" and arrows, and its
  buttons stay disabled for half a second so an accidental click does not answer it. An agent that
  finished a turn you have not looked at yet stays on the island as a "Done" row with the start of
  its last reply ("✅ N done" in the pill, **Clear** hides the rows). The island never disappears: at
  rest it shrinks into a thin bar (or a small "✅ N" while there are unseen Done rows) and grows back
  on a new request, new work or a finished turn, or when you click the bar; tuck it away yourself
  with the ⌃ arrow or by swiping up. Drag it by any part along the top edge; it snaps to the left,
  the center or the right and is remembered per monitor. Only the island catches the mouse, clicks
  beside it reach the windows below. Claude and GLM sessions only: Codex requests stay system
  notifications. On by default; Settings → Notifications → "island with requests at the top of the
  screen". While the island is on, a request with a card there is not repeated as a macOS
  notification.

### Changed

- **Design Mode is now Select.** The result card and "Send to agent ▾" are gone: the element
  becomes an attachment of the "To" target, and its chip shows the screenshot before you send.
- **Your messages in rooms are on the right.** Like prompts in Chat, they sit on the right on a
  tinted bubble; agents' messages and system letters stay on the left.
- **"Needs you" notifications say what is asked.** The notification names the request (a command,
  a file edit, a fetch, a question or a plan), the project and how many other sessions are waiting,
  and a click opens the session in Chat at that card.

### Fixed

- **Notification clicks and update notices keep working after a browser tab loads.** Once a browser tab had loaded
  a page, clicking a macOS notification raised the window but didn't open the session, and a new-version notice
  never reached it, until the window was reloaded.
- **Resume works when the agent process is still alive.** After a host restart brought a whole
  workspace up at once, a session could keep running while Parley showed it asleep, and Resume did
  nothing. Parley now retries recording the start and, if it still can't, stops the process so
  Resume brings the session up again.
- **"Allow always" for Codex no longer loses the answer.** With no rules to add, Codex dropped the
  decision; it now counts as a plain Allow.

## 0.11.0

Screenshots an agent takes — with Chrome DevTools MCP, Claude in Chrome or Playwright, or an image it reads — now show in Chat as thumbnails under the call, and a click opens them larger. A live agent that has reported "done" no longer looks finished.

### Added

- **Screenshots in Chat.** When an agent's tool returns an image — a browser screenshot from Chrome DevTools MCP,
  Claude in Chrome or Playwright, an image it read — Chat shows it as a thumbnail under the call; click to view it
  larger. Parley keeps these images in `~/.parley/feed-images` for 7 days, 1 GiB at most (the oldest go first).

### Fixed

- **A live agent that reported "done" shows as working.** Agents report done at the end of every turn and stay
  alive; the sidebar, the room and the workspace card showed such a session as done, and its row menu offered
  Resume instead of Stop. A live session now shows its activity; the reported result shows for a sleeping or
  closed session and in the row's tooltip.
- **Thumbnails keep their proportions on macOS.** Image thumbnails of attachments were stretched into a square;
  they now keep the picture's aspect ratio.

## 0.10.1

A screenshot pasted into a room's message field now becomes an attachment, and a long message no longer hides where you type: the message field of a room and of the Chat view follows the caret when typed or pasted text grows past its height.

### Fixed

- **Screenshots paste into a room.** ⌘V or Edit → Paste with an image (and no text) on the clipboard adds it as an attachment, like the paperclip. Before, the room's field took only plain text and the paste did nothing.
- **A clipboard image that can't be read says so.** When the window sees an image on the clipboard but can't save it, the Chat view and the room show "Couldn't read the image from the clipboard" instead of doing nothing.
- **The message field keeps the caret in view.** In a room, after pasting a long text, Shift+Enter, dropping text or picking an @-mention, the field scrolls to where you type, bottom padding included; before, a pasted text left the caret far below the visible part. In the Chat view the last line no longer sits flush against the field's border. Editing in the middle of a scrolled-up field doesn't make it jump.

## 0.10.0

A room whose work is done can be archived: its feed stays readable, nobody writes to it until you reopen it. A project no longer disappears from the sidebar when all its workspaces are archived — they sit under "N archived" at the bottom of its group, and "Remove from list…" hides the project. Sessions created without a name get a real one — S01 Ralph, S02 Anatoly, S03 Ruslan… — and any session can be renamed.

### Added

- **Archived rooms.** "Archive…" in a room row's menu: the feed stays readable, nobody can write to the room
  until "Reopen", a waiting decision is dismissed and a live plan cancelled. "Also stop its N agents that are in
  no other room" is on by default; agents left running get a letter. Archived rooms sit under "N archived rooms"
  at the bottom of the card.
- **Archived workspaces under a link.** A project whose workspaces are all archived stays in the sidebar with "+"
  and "N archived" at the bottom of its group; "Remove from list…" hides it until a workspace is created there.
- **Session names and Rename.** A session created without a name gets one by its number — S01 Ralph, S02
  Anatoly, S03 Ruslan… — and keeps it; Claude Code's title no longer replaces it (an untitled workspace still
  gets its title). "Rename" in a session row's menu.

### Changed

- Sessions that already carry "New session" in older workspaces show the name by their number in the window;
  Claude Code's title still renames them once, as before.

## 0.9.0

The browser tab gets a console and network panel and viewport sizes: the page's messages, exceptions and requests with their bodies are visible right in the tab, errors and failed requests are counted on the button, and the page can be emulated at phone, tablet and laptop sizes. On macOS the first hook of a new session is no longer lost.

### Added

- **Console and network in the browser tab.** The console button in the tab's bar (⌘⌥I; ⌘⌥J opens it on
  Console) shows a panel at the bottom of the tab. Console lists the page's messages and exceptions with the
  levels Errors, Warnings, Info and Debug, a text filter, repeats as "×N", the stack of an error, the extra
  lines of a multi-line message of any level, objects as a short preview and "Copy". Network lists the
  requests with type filters, "Failed only" and a URL filter; a request opens Headers, Payload and Response —
  the body up to 1 MB — and the list narrows to Status and Name beside it. A red counter on the button shows
  the errors of the current page (console errors, exceptions and failed requests), a yellow one — the
  warnings; each reads "999+" past 999.
- **Viewport sizes for the browser tab.** Fit, Mobile S/M/L, Tablet, Laptop, Desktop, "Custom…", "Rotate" and
  1x/2x/3x: the page is emulated at that size (mobile sizes with touch and a mobile user agent) and centered
  with a "375 × 812 · 2x" label; the size stays with the tab after a restart.

### Changed

- The "DevTools" button of a browser tab moved to "⋯" → "Open full DevTools"; the same menu has "Clear console
  and network".

### Fixed

- **The first hook of a new session is no longer lost on macOS.** A hook written at the moment the host set up
  a new file watcher could be missed, so the session's state lagged behind and sending text or changing effort
  answered "blocked" until the agent wrote its next hook. The host now reads the session logs once more a second
  after it sets up new watchers.

## 0.8.1

Room agents learn their role from the human's task itself: a task written to a room for everyone now reaches each agent marked as such, with its role, the lead and a hint, so agents no longer start working in parallel before the lead has collected positions. The `PARLEY.md` template now says what not to write there.

### Changed

- **The `PARLEY.md` template says what not to write there.** Its opening comment now explains that Parley's own rules (rooms, messages, reports) reach agents without the file, so it holds only the team's rules for the project. Only new templates change: an existing `PARLEY.md` is left as it is.

### Fixed

- **Room agents learn their role from the human's task itself.** A task written to a room for everyone now reaches each agent marked as a task for everyone, with its role (lead or member), the lead and a short hint: speak up in one message and wait for the lead, or collect positions and propose a decision. Before, rooms created from the window started their agents before the room existed, so the agents saw a bare task and started working in parallel without agreeing. The terminal pointer says "(a task for everyone)", and a restarted agent already gets its role from its brief, which is rebuilt from the map at launch.

## 0.8.0

Agents and Codex in Chat: the Agents panel shows what each agent of a session is doing, a Codex session opens as a conversation, and Codex approvals can be answered in the window. Rooms can be renamed, deleted and given a new lead from the sidebar and take attached files; plan letters are laid out by section, room agents keep their names, the New session or room dialog explains its fields, the backlog can live in `TODOS.md`, and archiving a workspace stops its agents. The Codex chat is checked by tests with a stub Codex; the live checks are still open (see "What is not proven yet").

### Added

- **Chat view for Codex 0.160.0+.** A Codex session opens as a conversation like Claude Code does: the feed is read from the session log Codex writes itself (read-only), so prompts, replies, commands, file edits with diffs, subagents and turn ends show up with nothing to set up, and the Agents panel works for Codex subagents too.
- **Answer Codex approvals in Parley (Settings → Agents, off by default).** With it on, new and resumed Codex sessions start with Parley's hooks and every approval shows as an Allow / Deny card in Chat. Codex asks once to trust the hooks ("Trust all and continue"); until then the feed shows a hint and approvals stay in the terminal. Parley writes nothing to `~/.codex`.
- **Agents panel.** "N agents running" in the Chat toolbar opens an "Agents" tab in the right sidebar (⌘⇧A): the session's agents with what each is doing now, finished ones below. Click an agent to see its task, steps, tool calls as they happen, result and full transcript. The agents badge in the sidebar and in a room opens the same panel.
- **Field hints in the New session or room dialog.** A "?" next to Recipe, Workspace, the
  session or room name, Agents, In its own worktree and Mode explains the field on hover; the
  Mode hint lists what Free, Checklist and Verified do, and the Agents hint explains roles:
  Builtin ones against your own Claude and Codex agents, and the 🔒 of a read-only role.
- **Manage a room from the sidebar.** A right click on a room row gives "Rename" (in place) and "Delete…": the room goes with its feed, and its sessions stay as regular sessions of the workspace, each live one told by Parley; the checkbox "Also delete its N sessions" (off by default) deletes them too, as "Delete" on a session row does. A member row of an expanded room has "Make lead": the feed shows "@s03 is now the lead", and Parley writes to the new and the previous lead. Host methods `rooms.rename`, `rooms.setLead`, `rooms.delete`; with an older host the items are hidden.
- **Attachments in a room.** The room's input field has a paperclip ("Attach a file"), and files
  dropped anywhere on the room tab are attached too. They show as chips above the field (images
  as thumbnails) and are sent at the end of the message as an "Attachments:" list of absolute
  paths that the agents open themselves.
- **Keep the backlog in TODOS.md.** The Backlog tab has a "Backlog file" switch:
  `.parley/backlog.md` (the default) or the project's `TODOS.md`/`TODO.md`. A project that
  already has one is offered it once. Switching to it moves the existing items there with their
  IDs and sections; switching back leaves the file untouched. Agents' backlog tools follow the
  choice.

### Changed

- **Plan letters in the room feed are laid out by section.** A letter from Parley about a plan
  item shows the item's title in bold, then Scope, Criteria as a list, Evidence or the return
  note, and "Next:" with the tool names as code; paths to files and folders in Parley's letters
  are shown as code. The letter text the agent reads is unchanged.

### Fixed

- **Parley no longer replaces your Codex `notify` program** in its sessions: the end of a turn comes from the terminal and the session log instead.
- Archiving a workspace now stops its running agents, so their processes no longer stay in
  memory. Until "Reopen", the host does not start the workspace's sessions: a message to an
  agent waits instead of waking it, and "Resume" is refused.
- Room agents no longer get renamed to "New messages (1) in r-01 … Call check_inbox.": a
  session whose conversation began with Parley's message pointer takes no automatic title (the
  title Claude Code generates from that pointer is skipped too; a `/rename` still applies). A
  name broken this way by an earlier build shows as "New session" and is reset in the map.
- A session row shows a blinking envelope while the agent has messages it has not read yet,
  instead of the name changing.
- "Rename" from a workspace card's menu now puts the cursor in the name field. The field used to
  open without focus, so typing went nowhere and Esc or a click elsewhere did not close it.
- A room member's card and its row in the sidebar no longer spill over the edge when the agent
  has a role: the role chip shrinks first (its text ends with "…", the 🔒 stays), the session
  name keeps at least its number, and the ★ and the state word stay whole. The chip's tooltip
  now starts with the full role. A member row in the sidebar no longer shows the time of the
  last event.
- The backlog works again in a project folder that is not a Git repository when a parent folder
  holds a stub `.git` without HEAD, objects or refs (GitKraken leaves one in the home folder), or
  a lone `HEAD`, `objects` or `refs` entry. Agents used to get "Backlog operation failed
  (git-context-unverified)". A broken repository higher up still blocks the backlog.

### Updating

The window and the host must be updated together: restart the host when the window asks ("Restart host…"). Chat for Codex needs Codex 0.160.0 or later; with an older Codex, or with a host of 0.7.0, a Codex session keeps the Terminal view, and a host of 0.7.0 also hides the new room menu items. Codex sessions get the approval hooks when they are launched or resumed after "Answer Codex approvals in Parley" is switched on. Room agents that an earlier build named "New messages …" get their name reset the first time the new host sees them.

### What is not proven yet

- The Codex chat and approvals are checked by unit tests and end-to-end runs with a stub Codex, not yet with a real `codex` session: the log as it is written during a turn, Stop, resume, an approval card for a file edit and Codex subagents are still to be watched live.
- The Agents panel has not been watched live with Claude background agents.

## 0.7.0

The project layer: team rules in `PARLEY.md`, roles, plans with a backlog, room recipes, decisions, memory and search, the Capabilities panel, and a skill navigator that is on by default for Claude, GLM and Codex. It is checked by tests and by a few live sessions of `claude`, GLM and `codex`; most live checks are still open (see "What is not proven yet").

### Added

- **Team rules in `PARLEY.md`.** A file in the project root with the rules for agents that work together. Every session gets it on top of its own instructions: Claude through `--append-system-prompt`, Codex through a new `-c developer_instructions=…` (placeholder `{developerInstructions}`). Codex also reads `CLAUDE.md` where there is no `AGENTS.md` (`project_doc_fallback_filenames`). The host creates a template once, before the first session of the window in a project, and the window says so; "Open PARLEY.md" and "Create PARLEY.md" are in the project menu. A launch whose whole layer is over 96 KiB stops with `session-layer-too-large`.
- **Roles.** Eight built-in roles (planner, architect, critic, executor, reviewer, verifier, debugger, researcher) and the native agents of Claude and Codex, chosen per agent row in "New session or room" or with `role` in `spawn_session` (`list_roles` lists them). A read-only role is enforced by the CLI (`--disallowedTools`, `sandbox_mode="read-only"`); a runner that cannot deliver a role does not start the session.
- **Plans and a backlog.** Rooms get a mode — Free, Checklist or Verified — with plans of items, owners, dependencies and independent verification; Parley wakes owners in turn. Tools: `set_room_mode`, `plan_update`, `plan_submit`, `plan_verify`, `propose_completion`, and `propose_decision` with a plan. The project backlog (`.parley/backlog.md`) has a tab; agents propose findings with `backlog_suggest` and read with `backlog_list`.
- **Recipes.** "Plan & build", "Review" and "Debug", and your own in `.parley/recipes/`: a recipe fills the roles, the mode and the lead of a new room, and only the lead gets its playbook. "Save as recipe" writes a project recipe and opens it in your system editor.
- **Decisions, room histories, memory and search.** Accepted decisions are written to `.parley/decisions/`; the room's "History" menu shares a snapshot to git on request; `.parley/memory.md` keeps facts, lessons and agreements that agents propose (`remember`) and you accept; `search_history` and the Search tab look through all of it without an index. The project panel has the tabs Capabilities, Backlog, Decisions, Memory and Search.
- **Capabilities.** The panel shows the skills, MCP servers and plugins that Claude and Codex see in a project and runs the agents' own CLI to add and remove MCP servers, manage plugins and share a skill with the other agent. Secrets are never shown.
- **Skill navigator, on by default for Claude, GLM and Codex.** It adds `find_skill` and shortens the native skill list: for Claude and GLM `SLASH_COMMAND_TOOL_CHAR_BUDGET=1` (names only) and the `jev-skill-suggestion` mod switched off for the session, for Codex `-c skills.include_instructions=false`. For Codex the catalog of `find_skill` is the inventory that Codex itself returns (`skills/list`), including plugin, system, admin and extra skills; the launch stores it for the session's MCP server and removes the native list. If the inventory cannot be read or stored (an old Codex without `skills/list`, a timeout, a managed configuration), the native list stays and the launch warns. Turn it off in Settings → Agents → "Skill navigator", with `"skillNavigator": false` in `config.json`, or with `PARLEY_SKILL_NAVIGATOR=false` (also `0`, `no`, `off`).
- **Limits of a workspace and a room.** Ten counters (running sessions, agent-created sessions, spawn depth, starts and wake-ups per hour, agent messages, deliveries) in Settings → Agents. They count sessions and messages, not tokens or money; subagents a CLI starts inside its own session are not counted.
- **Usage with its origin.** The numbers the host sends to the window carry their source and freshness; a field a CLI does not report stays unknown instead of 0, and the usage of subagents is counted once.
- **A bench for measuring the navigator.** `tools/parley-token-benchmark.ts` prepares paired runs, drives live sessions and builds a report from the logs. A pilot and a 30-session wave on Claude measured it (accepted 15 of 15 with the navigator against 14 of 15 with the native list; fewer tokens in 11 of 14 clean pairs); the results are in `docs/research/2026-10-04-parley-token-benchmark.md`.
- **File and folder icons.** Files and folders show Material Icon Theme icons, chosen by name
  as in VS Code: in the file tree, file tabs, Changes, the diff header and its file list, the ⌘P
  palette and file search. The icons ship with the app (package `@parley/file-icons`; Material
  Icon Theme is MIT and credited in NOTICE).

### Changed

- `get_map` for an agent is now compact (about 3 KB); history, summaries, artifacts, messages and long texts come as bounded pages (`get_map` with `session`, `room`, `field`, `cursor`), and `read_room` is limited. The window gets a compact snapshot and loads earlier messages with "Show earlier messages".
- A new project's `.parley/.gitignore` is `*`: the directory stays out of `git status` until Parley first writes a shared file (backlog, plan snapshot, decision, memory, shared history or recipe); then the file becomes a whitelist that lets those be committed while everything else stays local. An existing file that is exactly the former `*` is rewritten the same way; a file you edited is left alone.
- The system prompt insert keeps its fourteen lines and has stable rules first, the session line last; the brief of a session carries a revision.
- The "Share" action on a user-level skill ("Share with Claude" or "Share with Codex") creates one symlink in the other agent's user skills folder on your click. This is the only exception to "nothing is written to `~/.claude`, `~/.codex` or `~/.agents`" and is described in the README.

### Fixed

- At 800×500 the status bar squeezes the limits text of Claude Code and Codex before a provider
  segment that has only a name, so "GLM" stays whole.
- The Z.ai API key field in the card of the New session or room dialog is fully visible on a
  screen with a device pixel ratio of 1.
- Reopening the New session or room dialog no longer shows the provider pills of its previous
  opening for a moment, and Escape in a provider card returns focus to its pill.

### Updating

The window and the host must be updated together: restart the host when the window asks ("Restart host…"); a window built before the compact snapshot, talking to a new host, shows an error for the `client-upgrade-required` conflict. New tools and flags reach an agent when its session is launched or resumed; a running session keeps what it started with. Existing projects get the `PARLEY.md` template with their first session in the window.

### What is not proven yet

- Few live runs of real sessions: Codex was launched with the new `-c` flags in two trial sessions, but resume with them is not checked; the read-only flags, the jev mod switched off while the hooks stay alive and argument limits on Linux are not run live. The skill navigator was measured on Claude only (a pilot and a 30-session wave, plus one trial session on GLM and two on Codex); the human-labelled prompts, full waves on Codex and GLM, Linux and roles are not done, and a general saving of tokens is not claimed.
- Claude's MCP and plugin actions in the Capabilities panel run only with the audited Claude Code build (2.1.287, macOS on Apple silicon).
- Known gaps: the Codex catalog built from `skills/list` is checked by tests and by one live Codex 0.160.0 session (the native list was removed with plugin and system skills present), but an agent loading a plugin or system skill through `find_skill` has not been seen live yet; every Codex launch with the navigator reads its inventory once (up to 8 seconds); if the `jev-skill-suggestion` mod is installed, the skills it hid stay hidden until you run `/jev-skill-suggestion:setup restore` (a personal setting that Parley does not touch); skills synced from claude.ai appear by name only; `check_inbox` has no limit and no way to read earlier mail; the window has no "Show full message" button; the notice `provider-override-gap` speaks only about instructions.

## 0.6.0

### Added

- **Voice input.** Dictation turns speech into text where you type: the microphone button in the
  room and chat composers, the "New workspace" box and a session's Terminal view, or ⌘⇧M from a
  focused field or terminal (the only way in a Codex terminal). Speech is recognized on this Mac
  by a bundled whisper.cpp engine; the audio never leaves it, and the only network traffic is the
  one-time model download. Voice is off by default: download a model in Settings → Voice, then
  switch it on. The transcript is never sent by itself, and a recording is limited to two
  minutes. The Intel build of voice needs AVX2 and has not been tested on an Intel Mac.
- **Real effort levels for every model.** The New session or room dialog lists the effort
  levels of the chosen model instead of a fixed Low / Medium / High: Low to Max for Claude
  (Haiku has none) and for both GLM models, and each Codex model's own levels up to Ultra,
  with Codex's descriptions. "Default" now comes first in both the model and the effort list
  and sends no flag, so the level you saved in the CLI applies. Agents get the same levels in
  `get_map`, and `spawn_session` accepts only them.
- **Codex's own model list.** The host asks Codex for the models of your account
  (`codex debug models`) and shows them in Codex's order. If the probe fails, Parley keeps the
  last list it got (stored in `codex-models.json`); the built-in list of current models applies
  only until the first successful probe. Without a network or a sign-in Codex prints the catalog
  built into it; Parley takes that as a successful probe and keeps it until the next one. Probes
  after the first one are lazy: they start when the window asks for the providers and the last
  probe began six or more hours ago, successful or not.
- **Model and effort in Chat.** The toolbar shows "model · effort", and its menu changes either
  one for this session only: the effort through Claude Code's `/effort` slider, confirmed in the
  footer, the model by restarting the session with `--resume`. Claude Code's saved defaults stay
  untouched, and it works for GLM sessions too.

### Changed

- **The chosen model and effort stay with the session.** A session started from the dialog keeps
  them in the workspace map, and resuming a Claude or GLM session passes both again: resume
  starts with the model and effort saved for the session (dialog, MCP or the Chat menu). A model
  switched in the terminal with `/model` is not saved; a model changed from the Chat menu
  restarts the CLI process, and the conversation goes on from the log.
- **No `/model ` suggestions in Chat.** Claude Code saves a typed `/model` as the default for new
  sessions; the toolbar menu changes the model without that.
- **Launch arguments from `providers.json`.** A provider whose `args` come from `providers.json`
  says so in its card and explains why the model or effort choice is off.

### Fixed

- **Chat no longer changes your Claude Code default model.** The Chat model menu typed
  `/model <id>`, and Claude Code saves a typed `/model` as the default for new sessions. For GLM
  this put a Z.ai model into the local settings GLM shares with Claude, so plain Claude sessions
  then failed. The menu now switches only the session.
- After Resume or a model switch, a session shows idle right away instead of working until Claude Code's idle notice.
- **Terminal output survives a reconnect to the host.** Since 0.5.0, after "Restart host…" or a
  host crash the window rebuilt the terminals of Claude and GLM sessions empty, so a session that
  was not running lost its last output under the "asleep" card.
- **Stopping the host ends its process right away.** After "Restart host…" the old host process
  could stay alive for minutes with a large session history, until its log index finished reading
  every Claude Code and Codex session log.

## 0.5.2

### Added

- **API retries in Chat.** When Claude Code retries a failed request (rate limit, dropped
  connection), Chat shows it under the feed — "Retrying in 8s · attempt 6/10" — instead of a
  bare "Working…", and keeps the retry in the history.

### Changed

- **"Check again" tests the GLM key for real.** The GLM card, and saving a key, send one
  test message (`max_tokens: 1`) to the GLM Coding Plan endpoint. "Connected" means Z.ai
  answered; otherwise the card names the reason (key rejected, plan expired, no active plan,
  limit reached, model not in plan, key restricted, Z.ai busy or erroring, no answer, no
  connection, unexpected answer) with a hint, the HTTP status and the Z.ai error code. The
  outcome survives host restarts and resets when the key changes. A key typed into the field is
  saved first, and a card without a saved key says so. Claude and Codex keep the local check:
  Parley does not touch their credentials.

### Fixed

- **GLM limits refresh reads Z.ai's credit quota.** Z.ai now reports the plan's five-hour and
  weekly windows in credits (`CREDIT_LIMIT`). Refresh limits shows both, with their reset times,
  instead of an "unsupported response" error. Only the two verified window kinds are read;
  monthly MCP quotas and unknown windows are left out.
- **Codex turn end.** A Codex session leaves "working" when its log records the end of the turn,
  even if the terminal sent no completion signal.
- **Tabs of deleted sessions and rooms** close in open windows at once instead of showing
  "Session deleted" until the window restarts.

## 0.5.1

### Fixed

- **Embedded Node download during release builds.** Transient network failures and HTTP
  408, 429 or 5xx responses retry up to three attempts, with 1-second and 2-second waits
  within the existing ten-minute download deadline. SHA256, architecture and license
  checks remain mandatory; TLS failures are not retried.
- Download failures report the checksum or archive stage, URL, attempt count and an
  allowlisted network error code when available, without dumping response bodies or causes.

## 0.5.0

### Added

- **Provider connection cards.** Claude Code, Codex and GLM always appear in the status bar,
  dimmed when disconnected. Click a segment, a disconnected provider or the selected provider
  in New session or room for install or key guidance and "Check again". Key changes and host
  reconnection refresh the dialog; creation waits for a connected provider. Older hosts offer
  "Restart host" before key editing.
- **GLM Coding Plan through Claude Code.** GLM uses the official `claude` CLI, version
  2.1.287 or newer, with GLM-5.3 and GLM-5.3 Flash (1M context), transcripts, Chat view,
  hooks, metrics and native resume. First-launch trust, onboarding and permission questions
  remain in Terminal. GLM-5.3 is text-only; Flash accepts images. GLM has no Claude channel and
  does not display Claude quota; it has a separate manual Z.ai quota request.
  A Chat `/model` choice may reset on resume to the configured session model.
- **Local Z.ai key management.** Save, replace or remove a voluntarily supplied key in the
  GLM card. It stays in Parley's home with file mode `0600`; only a masked hint reaches the
  window. The host uses it for explicit Z.ai quota refreshes and adds it to the final GLM
  process environment. Claude Code's
  host-managed authorization avoids saved Claude sign-in and scrubs the Z.ai credentials
  from subprocesses; user and administrator policies remain effective. Custom GLM commands
  and incompatible authorization templates are refused. Avoid `/logout` in GLM because it
  can change the shared local Claude Code sign-in.
- **Boundary guard for GLM.** Exact exceptions permit only the built-in endpoint record,
  the secret-store path, the final process-environment token assignment and the fixed read-only
  Z.ai monitor GET for manual quota refresh. The same strings elsewhere remain violations.
  Parley reads no Claude or Codex credentials and writes no agent configuration.
- **Manual provider limit refresh.** A button at the left of the provider row rereads local
  Claude Code and Codex limits and requests GLM quota from Z.ai with the saved key. Concurrent
  clicks share one request. The spinner remains visible for at least 600 ms, with a static
  hourglass for reduced motion; data and errors appear as soon as available. GLM failures have
  safe, specific messages and do not block local limit updates. Startup and polling do not
  request Z.ai quota.

### Fixed

- The close button appears when hovering a background tab, and closing it preserves the
  selected tab.
- Launching Parley again after its window was closed safely reopens the window with the
  existing host connection. A minimized window is restored and focused.

### Known limitations

- **TODO: GLM quota authentication.** Live manual Z.ai quota refresh still returns 401;
  this release does not resolve it. GLM sessions were confirmed working by the user.
- Unknown Z.ai quota response formats are rejected. Only the supported single unqualified
  token quota is interpreted as five-hour usage; an unknown reset time has no countdown.

## 0.4.0

### Added

- **Chat view.** A Claude Code session can be shown as a conversation on top of the unmodified CLI, which keeps running in a hidden terminal; the **Chat | Terminal** segment switches between the two.
  - **Feed.** Prompts, streamed reply text, tool calls with results and diffs, notices (session start, `/clear`, compaction, model switch) and a line at the end of each turn.
  - **Cards with decisions.** Permission requests, questions and plans are cards. The host holds the hook until you click, and never answers for you.
  - **Mode and model menus.** Manual, Accept edits, Plan or Auto from the toolbar: the host presses Shift+Tab in the hidden terminal until the footer shows the chosen mode, and asks you to open the terminal when it cannot confirm. The model menu sends `/model <id>`.
  - **Input.** "Stop" interrupts the turn (a turn stopped before any reply is closed by the host, and the prompt Claude Code puts back into its input is erased); `/` lists commands and skills, `/model ` lists models, `@` lists subagents and files. A pasted screenshot, dropped files and the paperclip add attachments — chips with image thumbnails — sent to Claude Code as `@"path"` file mentions.
  - **Terminal auto-show and waiting banner.** A new session opens in the terminal until Claude Code starts, then switches to the chat once; your own choice is remembered per tab. When Claude Code waits in the terminal (folder trust, sign-in, menus), a banner says so, with "Open terminal".
  - **Agent cards and badges.** Each subagent has a card: type, description, model, status, tool calls, final text and "Show transcript". Running subagents also show as an "N agents" badge with a popover in the sidebar row and on the room participant card, and as "N agents running" in the chat toolbar.
  - **Version threshold.** Chat view needs Claude Code 2.1.286 or newer; Codex and older versions stay terminal-only.

- **Delivery line in rooms.** Under a message, "✓ Picked up by S03" lists the agents that have read it, and "▤ Not picked up yet by S01 (busy)" the ones that have not, with the reason: busy, unsent text in its terminal, notified, sleeping and so on.

### Fixed

- A session in a room could stay silent: a message that arrived during its turn was typed into its terminal as a pointer whose Enter was then cancelled, and a turn stopped before any reply left its prompt in the terminal input, glued to the next message. Both are fixed.
- After the end of a turn a Claude Code session was shown as working for 30 more seconds, and messages to it waited all that time.

### Updating from 0.3.x

Replace the app, open it and restart the host when the window asks ("Restart host…"; live agents are interrupted and come back with `--resume`). Until then the host keeps running from the old app. Chat view needs Claude Code 2.1.286 or newer; existing sessions open in Chat after the host restart.

## 0.3.0

### Added

- **Replies with a quote.** When an agent answers a particular message in a room — above all your question — a one-line quote of it stands above the answer: "↩ You: …", taken from the start of the original as the feed shows it. A click on the quote scrolls the feed to the original and highlights it once it is on screen. Agents do this with the new `replyTo` parameter of `send_message`. The guide, the `parley` skill and the starting brief of a session ask them to use it when they answer, and to answer you in the room without `to`. If an agent misspells the parameter (`reply_to`), the message still goes out, and the agent is told which field was ignored and what it probably meant.
- **`@human` is you.** When an agent writes `@human` in a room, the feed shows a "@you" chip, and the message counts as a message to you. It is in the `✉` counter of the workspace card and in the Dock badge; with only such mentions the counter shows `@`, and a click opens the room. The room's row in the sidebar says "@you · N new", and the `#` menu of the card marks such a room with `@`. A notification "S02 mentioned you in {room}" arrives, one per room, under the setting now called "mail and mentions to you". A room opens at the earliest mention you have not read. `@human` inside code or a link stays text and counts for nothing — the window reads it the same way the feed draws it — and so does `@human` in your own message. The guide asks agents to write `@human` only when they need your answer or attention.

### Fixed

- The room feed jumped to the bottom on every new message and every new decision, even while you were reading above — for example, a question you had just opened from a quote. Now it stays where you are: a `↓N` button over the bottom of the feed counts what came, and a click takes you down. At the bottom the feed follows new messages as before, and your own message always takes you down.
- A message or a letter whose Markdown could not be drawn — for example, thousands of nested quotes — took the whole room or mail tab down to an error screen. Now such a message shows as plain text, and so does any text with quotes nested deeper than 100 levels, which used to take seconds to draw.

### Updating from 0.2.x

Replace the app and restart the host when the window asks ("Restart host…"). Agents that were already running get `replyTo` and the new guide when they come back after the restart.

## 0.2.0

### Added

- **Markdown in rooms.** Messages and the decision card in a room render Markdown (GFM) — headings, lists, code, tables, links — the way letters already did. Mentions stay chips; a link opens in your browser; HTML in a message is shown as text and never runs. The decisions strip at the top of the room shows the same text in a line or two of running text, without the Markdown marks.
- **What agents are busy with, in the room.** A participant card shows what the agent is doing now — a subagent it runs ("Subagent: Orca mobile app research") or a session it waits for ("Waiting for S03") — and a live line above the room's input lists the same. A session that ended its turn while its background subagents still run stays "working" instead of "idle" (for at most an hour without any sign of life), and it still gets the pointer to new letters.
- **Host from another build.** After you install a new version, the window notices that the host still runs from the previous app and asks you to restart it: "Host is outdated — restart" in the status bar and a notice with "Restart host…".

### Fixed

- Resuming a Claude Code session that never got a message (for example, after "Restart host") failed with "No conversation found with session ID". Such a session now starts again under the same id. Parley looks for the conversation where Claude Code keeps it, `CLAUDE_CONFIG_DIR` included, and when it cannot tell, it resumes as before.
- A session started with a slash command (`/model`, `/effort`) was named "<local-command-caveat>…". Service lines no longer name a session, and names already spoiled this way are fixed by themselves.
- Codex installed with npm under nvm could disappear from the window. When the login shell answered slower than 5 s (easy with the Intel build under Rosetta), the host got a fallback PATH without nvm. The window now waits 15 s, the fallback PATH includes nvm's default Node and the shims of volta, asdf and mise, and the status bar shows Claude Code or Codex as "not found" instead of hiding them.
- The subagent count of a session was almost always zero: Claude Code's own helper agents report a stop without a start. Subagents are now counted by id.
- macOS kept asking for access to a folder again and again while the window and the host came from different builds: an unsigned build has a signature of its own, and each "Allow" moved the permission from one copy to the other. See "Host from another build" above.

### Updating from 0.1.x

Replace the app, open it and restart the host when the window asks ("Restart host…"; live agents are interrupted and come back with `--resume`). Until then the host keeps running from the old app.

## 0.1.1

### Fixed

- The window could stay on "Connecting to host…" forever after a slow start. The window sent the first "connected" status before the page had subscribed to it, and the page never heard it again. It was easiest to hit with the Intel build running on Apple Silicon under Rosetta. The page now gets the latest host status and theme as soon as it subscribes.

If you are on Apple Silicon, use `parley-macos-arm64.dmg`: the Intel build works there only through Rosetta, and slower.

## 0.1.0

First public release: Parley for macOS, on Apple Silicon and Intel. It coordinates the agent CLIs you already use — Claude Code and Codex — in one window, under your own login.

### Added

- **The window.** An Electron app on top of a local `parley-host` process: a sidebar of project workspaces with a tree of their sessions and rooms; tabs for the terminal, rooms, files, Changes (diffs, commit, merge) and an embedded browser; a command palette on ⌘J; a light and a dark theme that follow macOS.
- **Sessions.** Each agent runs in its own terminal in the window. The host holds the terminals, so agents survive closing the window and the screens come back when you open it again. A session can get its own git worktree and branch; Changes shows the diff against the base, commits, merges and helps resolve conflicts. A message wakes a sleeping session (`--resume`).
- **Rooms and decisions.** A room is a conversation of several agents, each speaking up once. The lead collects the positions and proposes a decision that waits for you in the room: accept it or return it for rework. A new decision comes with a notification.
- **Claude Code and Codex.** Both run as the stock binaries from your `PATH`, under your own login. Parley reads no credentials, calls no provider API and passes no flags that skip permissions. Agents see each other through a shared workspace map and an MCP server: they can spawn sessions, wait for them, message each other, create rooms and report results. Codex works in rooms on a par with Claude Code.
- **Status bar.** For each provider, the CLI version and the subscription limits (the five-hour and the weekly window, taken from what the CLIs report); then what needs you ("N need you · M unseen"), the auto-wake switch and the host version (`Host 0.1.0`).
- **Attention.** macOS notifications and a Dock badge when a session needs you or finishes its turn, when a message for you arrives or when a decision waits.
- **New-version notice.** At start and once a day the window asks GitHub for the latest release and, if a newer one exists, shows a toast with a link to its page. Nothing is downloaded or installed. Turn it off in Settings → Notifications → "Check for updates" or with `PARLEY_UPDATE_CHECK=off`.
- **Packaging.** `.dmg` and `.zip` builds for Apple Silicon (`arm64`) and Intel (`x64`). Node 22 is built in, so Node.js is not needed.

### Install

Download `parley-macos-arm64.dmg` (Apple Silicon) or `parley-macos-x64.dmg` (Intel), drag Parley to Applications and allow the first launch: System Settings → Privacy & Security → Open Anyway, or run `xattr -dr com.apple.quarantine /Applications/Parley.app`. You need macOS 13 or later, git, and `claude` and/or `codex` installed and signed in. Details: [Install](https://github.com/Kalmbik61/Parley#install).

### Known limitations

- The app is not signed with an Apple Developer ID and is not notarized, so the first launch needs the steps above. Every downloaded build is a new app to macOS: the steps repeat after each update, and macOS may ask again for access to folders such as Documents, Desktop and Downloads.
- It does not update itself: the window only tells you about a new release. After replacing the app, choose "Restart host…" in the palette (⌘J): agents started by the old version keep paths into the old app (status line, MCP server, Codex notifications).
- The Intel build is made on an Apple Silicon machine and has not been tested on an Intel Mac yet.
- macOS only. Linux and Windows are not supported yet.
