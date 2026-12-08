# Session starts a room recipe — acceptance (sg-98, task 6.1)

## Automated check

`packages/desktop/e2e/room-recipes.spec.ts`, test «сессия запускает рецепт (sg-98)»: passed twice in a row (12.5 s, 14.2 s)
against the built window with the stub agent. It covers: `start_recipe builtin:debug` from a window-started session without
a role (no error, 2 new sessions, one checklist room with the recipe snapshot, lead from the result), the chip «Debug» with
the title «Recipe: Debug · started by S01» and the first feed line «Started by @S01 seed from recipe Debug», a repeat call
(same `roomId`, no new sessions), `builtin:review` refused with `mode`, a call from a created member refused with
`recipe-session`.

Pictures at 800×500, chip open: `session-start-recipe-screens/recipe-chip-light.png`, `recipe-chip-dark.png`.
Russian picture: not taken.

## Manual check with a real Claude Code session

Status: **not run: the human did not consent** (it spends the human's subscription; the lead has not asked yet).

What the check would record: a real Claude Code session without a role, in a trial project, gets the task «Add a CHANGELOG
line for X. Use the Parley workflow.» and the record names:

- the tool the model called first (`list_roles {recipes}`, `start_recipe`, its own Workflow or a subagent);
- whether a room was created (id, mode, recipe);
- the text of the answer the model got from the tool.
