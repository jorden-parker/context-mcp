Review the current session and save any important context before compacting:

1. Identify any decisions, conventions, bugs, dependencies, or other important context from this session that hasn't been saved yet
2. Save each piece of context using `context_write` with the appropriate category
3. After saving, run `/compact` preserving the fact that context has been saved to the database
