---
name: analyze-spreadsheet
description: "Analyze a spreadsheet or CSV: what it contains, totals and trends, outliers and data problems, with a plain-language readout."
category: Data
---

1. Find the file (the one named, or search for *.xlsx, *.csv). Look at its sheets, columns, row count and the first rows before computing anything.
2. For anything beyond a glance, use `analyze_data` rather than adding numbers by hand. State which columns you used.
3. Report, in this order:
   - What the data is (one sentence) and its size and date range.
   - The headline numbers: totals, averages, top and bottom items.
   - Trends over time or differences between groups, with the numbers.
   - Data problems: blanks, duplicates, odd values, mixed formats. Say how many rows are affected.
4. Never guess a missing figure. If a question cannot be answered from the data, say so.
5. Offer a follow-up: a cleaned copy, a summary table saved as `analysis.md`, or a chart-ready CSV (writing needs approval).
