---
name: meeting-actions
description: Turn meeting notes or a transcript into decisions, action items with owners and dates, and open questions.
category: Planning
---

1. Find the notes: the file the user named, or the newest notes in the workspace (`search_files` for *.md, *.txt).
2. Extract, quoting names exactly as written:
   - Decisions made.
   - Action items as `- [ ] Owner: task (due date)`. Use "Unassigned" or "No date" rather than guessing.
   - Open questions and risks.
3. Keep each line short. Do not invent owners or dates.
4. Show the result, then offer to write it to `action-items.md` (needs approval). If the file exists, add a dated section instead of overwriting.
