---
name: create-skill
description: Turn a workflow the user describes (or one just done in this chat) into a reusable skill saved for future chats.
category: Skills
---

1. Work out the recurring task: what triggers it, the inputs, the steps, and what a good result looks like. If this chat just did the task, use what worked.
2. Ask at most one question, only if the trigger or the output is unclear.
3. Write the skill:
   - `name`: short kebab-case, verb first (for example `prepare-board-pack`).
   - `description`: one sentence that says when to use it. This is what decides when the skill gets picked, so name the situations and the words a user would say.
   - `body`: numbered steps, written as instructions to the assistant. Name files, folders and formats exactly. Include the checks to run before finishing. Keep it under about 60 lines; see `guide.md` for patterns.
4. Show the draft, then call `save_skill`. Tell the user they can run it with `/name`.
