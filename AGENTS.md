# Project rules

## Language

Everything that leaves the working tree is written in English:

- commit messages, subject and body;
- pull request titles and descriptions, review comments and replies on GitHub;
- `CHANGELOG.md` entries and release notes;
- branch and tag names.

This overrides older plans and specs in `docs/` that ask for Russian commit messages.

Code comments, tests and documents under `docs/` keep the language of the surrounding text.

## Working documents

Specs, plans, research and spikes, audits, reviews, design handoffs, screenshots, recordings, backlogs and agent
notes stay out of the repository. Keep them in the main checkout's local `docs/`, which git ignores, or outside the
repository. The only tracked file under `docs/` is `docs/install-ru.md`; CI fails when anything else is tracked
there.

Data from other projects or from live sessions never goes into the repository, including code, tests and fixtures:
project names, paths, session or room ids, questions, messages, logs and screen captures. Tests use small synthetic
examples.
