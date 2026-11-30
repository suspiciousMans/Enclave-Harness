---
name: extract-to-table
description: Pull structured data (names, dates, amounts, items) out of documents or emails into a table or CSV.
category: Data
---

1. Agree the columns with the user (or propose them from the request) before extracting. Name the source files.
2. Read each source and extract one row per item. Copy values exactly as written. Leave a cell empty when the source does not say, never guess.
3. Add a `source` column with the file name, and a `note` column for anything ambiguous.
4. Show the table, count rows per file, and flag files that gave no rows.
5. Offer to save as `extracted.csv` (saving needs approval).
