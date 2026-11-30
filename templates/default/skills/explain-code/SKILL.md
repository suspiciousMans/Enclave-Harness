---
name: explain-code
description: Explain what code does, how it fits together and how to change it, for someone new to it.
category: Code
---

1. Read the file or folder named, starting from the entry point (main, index, or the exported function). Follow calls only as far as needed.
2. Explain at three levels: one sentence on the purpose; the main parts and how data flows between them; then the tricky details (state, side effects, error paths).
3. Point to files and functions by name so the reader can follow along. Use a short example call when it helps.
4. End with where to make the change the user probably wants, and what could break. Say plainly if something is unclear or looks wrong.
