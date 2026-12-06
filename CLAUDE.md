## Code comments

Code ships bare. A comment earns its place only by stating a _why_ that the code and names cannot show: a console quirk, a workaround, a non-obvious constraint. A docstring carries only what the signature leaves out: side effects, errors, units. A clear name with a clear signature gets no docstring.

These kinds of comment get deleted, because each restates what the code already shows:

- a docstring that rephrases the function name and parameter types
- a comment above a list or a `switch` that names what the entries are
- a field comment that repeats the field's name in words

Before every commit, list the added comments with `git diff --cached | grep -E '^\+\s*(//|/\*|\*)'` and delete each one that fails the _why_ test. An empty list is the normal result.

## Issue tracker

Issues are tracked as local markdown files under `.scratch/<feature>/issues/`, with a `**Status:**` line (`ready-for-agent`, `blocked`, `done`).
