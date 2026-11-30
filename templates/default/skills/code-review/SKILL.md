---
name: code-review
description: Review code or a change for bugs, risks and clarity. Use when asked to review a file, a folder or a diff.
category: Code
---

1. Find what to review: the files named, or the changed files (`git diff` if the workspace is a repo). Read them fully, plus the code they call when it matters.
2. Look for, in priority order: wrong behavior and edge cases, security problems (input handling, secrets, injection), error handling, data loss, concurrency, then readability and tests.
3. Report findings as a list, most serious first. Each one: file and line, what is wrong, why it matters, a concrete fix. Mark each as **must fix**, **should fix** or **nit**.
4. Say what is good in one or two lines so the review is balanced. Do not pad with style opinions the project does not enforce.
5. If nothing serious turns up, say so plainly. Do not edit files unless asked; offer the fixes instead.
