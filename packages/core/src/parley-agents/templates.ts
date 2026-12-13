/** Fixed instructions for Describe it. The renderer appends the human's description verbatim. */
export const PARLEY_AGENT_BUILDER_TASK = `Load the parley-agent-builder skill using find_skill and follow it. Draft one Parley agent from the human's description below. Ask at most one question, and only if you cannot draft the agent without the answer. Call propose_agent exactly once, then finish with report(done). Do not run the proposed agent, edit project files, or save the agent yourself. After report(done), Parley saves the proposal as the agent by itself and closes this session: nobody reviews or edits it first. So the instructions must be ready to run as written, and the report is one or two lines. This overrides what the skill and the propose_agent answer say about the human reviewing the proposal: do not ask the human to review, accept or look for it in the Agents tab.`;

export type ParleyAgentTemplateMode = 'reads' | 'session' | 'own';
export type ParleyAgentTemplateColor = 'clay' | 'olive' | 'slate' | 'plum' | 'ochre' | 'teal';
export type ParleyAgentTemplateTool = 'files' | 'git';

/** One line of the Describe it task: the mode chosen in the form and what it means for the instructions. */
export const PARLEY_AGENT_BUILDER_MODES: Readonly<Record<ParleyAgentTemplateMode, string>> = {
  reads: 'Chosen mode: Reads and reports. The agent has no terminal and no human to ask: it only reads, through the Parley tools of its tool groups, with no shell and no edits, and its result is a written report. Write the instructions for this mode.',
  session: 'Chosen mode: Works in a session. The agent is an ordinary agent session started from a card on the board, where the human can answer it. Write the instructions for this mode.',
  own: 'Chosen mode: Works on its own. The agent works in a separate copy of the project and cannot ask questions; Parley turns the copy into a branch after it reports, so the instructions must not use git commands that write. Write the instructions for this mode.',
};

export interface ParleyAgentTemplate {
  id: string;
  name: string;
  description: string;
  mode: ParleyAgentTemplateMode;
  color: ParleyAgentTemplateColor;
  tools: readonly ParleyAgentTemplateTool[];
  instructions: string;
}

export const PARLEY_AGENT_TEMPLATES = [
  {
    id: 'commit-watcher',
    name: 'Commit watcher',
    description: 'Looks at new commits and flags risky ones.',
    mode: 'reads',
    color: 'clay',
    tools: ['files', 'git'],
    instructions: `Look at the git commits since your last run. Read each commit message and the files it changed. Flag any commit that touches security, authentication, payments, or infrastructure. A finding is one commit with a short explanation of the risk. If nothing looks risky, say "No risky commits found."`,
  },
  {
    id: 'code-reviewer',
    name: 'Code reviewer',
    description: 'Reviews the change of a card and lists the risks.',
    mode: 'session',
    color: 'plum',
    tools: ['files', 'git'],
    instructions: `Review the change described in the task. Read the relevant files and diff. List risks, bugs, or missing tests. Do not edit files. Do not run commands that modify the project. If no issues are found, say "No issues found."`,
  },
  {
    id: 'bug-fixer',
    name: 'Bug fixer',
    description: 'Fixes a failing test in its own copy, hands you a branch.',
    mode: 'own',
    color: 'olive',
    tools: ['files', 'git'],
    instructions: `You are given a failing test or a described bug. Reproduce it, then edit the minimal amount of code to make the test pass or fix the bug. Run the relevant tests to verify. Work in your own copy of the project. Report the files changed and the test results. Do not open pull requests.`,
  },
  {
    id: 'docs-drift',
    name: 'Docs drift',
    description: 'Compares docs with code and lists what is out of date.',
    mode: 'reads',
    color: 'ochre',
    tools: ['files', 'git'],
    instructions: `Compare the project documentation (README, docs/, and inline guides) with the source code. Look for documented options, environment variables, CLI flags, or API endpoints that no longer exist in code, and for code behavior that is not mentioned in the docs. List each mismatch with the doc file and the code location. If docs and code agree, say "No drift found."`,
  },
  {
    id: 'dependency-checker',
    name: 'Dependency checker',
    description: 'Finds outdated packages and what upgrading would touch.',
    mode: 'reads',
    color: 'teal',
    tools: ['files', 'git'],
    instructions: `Check the project's dependency manifest (package.json, requirements.txt, or equivalent) and lockfile. Compare declared version ranges with the versions pinned in the lockfile. Look for duplicate packages, conflicting version ranges, and source files that import each dependency. A finding is a mismatch, duplicate, conflict, or dependency used in code but missing from the manifest. Do not name a latest version unless you can read it from data already present in the project. If no issues are found, say "No dependency issues found."`,
  },
  {
    id: 'test-gap-finder',
    name: 'Test gap finder',
    description: 'Lists recent code that no test covers.',
    mode: 'reads',
    color: 'slate',
    tools: ['files', 'git'],
    instructions: `Look at source files changed in the last few commits and check whether they have corresponding tests. A finding is a source file or function changed recently with no test coverage. Mention the file and the missing test scenario. If all recent changes are covered, say "No test gaps found."`,
  },
] as const satisfies readonly ParleyAgentTemplate[];
