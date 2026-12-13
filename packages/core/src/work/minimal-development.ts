/** Fixed native asset, loaded by the CLI on demand; never appended to a prompt. */
export const MINIMAL_DEVELOPMENT_NAME = 'minimal-development';

export const MINIMAL_DEVELOPMENT_SKILL_MD = `---
name: minimal-development
description: "Use for implementing, fixing or reviewing code: choose the smallest complete change, reuse existing code and standard platform features, and verify the actual result."
license: MIT
---

# Minimal development

The best code is the code never written. Solve the whole task with the least new code. This skill does not change permissions, your assigned scope, required behavior or the human's reporting requirements; those take priority.

## Before you write

Read the task and the code it touches. List every place the change reaches: callers, tests, fixtures, configuration, exports. Note what it could break for users: data it could lose or expose, callers that would stop working. Change what is inside your assignment. If something outside it must change too, tell the lead or the human before you claim completion. A reviewer reports and changes nothing.

For a bug, reproduce it first when you can. Before you edit, grep every caller of the function you are about to touch, then fix the root cause once in the shared code.

## The smallest complete change

Take the first option that fully works:

1. Does it need to exist? Skip extras nobody asked for and name them in one line. Never skip a requirement.
2. Already in this project? Use it the way the surrounding code does.
3. Standard library or a platform feature? Use it.
4. An installed dependency? Use it. Add a new one only for a demonstrated need.
5. Otherwise write the minimum clear code.

- Deletion beats addition. No abstraction, wrapper, option, conversion or "for later" code without a present need.
- The shortest working diff wins once you know everything it must touch. Code that needs decoding is not short.
- Between options of similar size, take the one that is correct on edge cases.
- Comment only the why the code cannot show, in one line.
- Mark a deliberate shortcut with a known limit in a code comment: \`shortcut: <the limit>, <when to replace it>\`.
- Leave other people's changes and unrelated code alone.

Never cut: input validation, authorization, data integrity, useful error handling, accessibility, anything the human asked for. Code you move or merge keeps its own checks.

## Verify

Run the checks the task and the project require, and check the changed behavior even after a trivial edit. New non-trivial logic (a branch, a loop, a parser, money or security code, a new script) leaves one small test; a trivial change needs no new test. Do not repeat a passing check without a new reason.

In the report, say what you skipped or did not check and any risk the human must know.
`;

export const MINIMAL_DEVELOPMENT_LICENSE = `MIT License

Copyright (c) 2026 DietrichGebert

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
