---
name: time-budget-under-40-min
description: Use when a worker card has a 40-50 minute runtime budget and every step must fit it.
---

## Rules

- Size the card before starting: a coder needs roughly one minute per ~120 lines of
  deliverable. Anything bigger must be split into another card.
- Commit as soon as the gates are green; target the commit at T+30.
- Start the single judge right after the commit, not after optional polish.
- Do the merge and the handoff before any optional polish; polish is what gets dropped.
- If the clock runs out anyway, leave the branch committed with a note explaining what is
  missing, so the retry reuses the work instead of starting over.
