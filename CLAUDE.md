## Code comments

Code ships bare. A comment earns its place only by stating a _why_ that the code and names cannot show: a console quirk, a workaround, a non-obvious constraint. A docstring carries only what the signature leaves out: side effects, errors, units. A clear name with a clear signature gets no docstring.

These were deleted in the comment sweep. Each restates what the code already shows:

- `/** Wait until every queued takeover and give-back has been sent. */` on `settled()`
- `/** True while a TCP connection is open. */` on `isConnected`
- `/** Sets received for a path, in order, as ascii. */` on `setsTo(path)`

Before every commit, list the added comments with `git diff --cached | grep -E '^\+\s*(//|/\*|\*)'` and delete each one that fails the _why_ test. An empty list is the normal result.

## Issue tracker

Issues are tracked as local markdown files under `.scratch/<feature>/issues/`, with a `**Status:**` line (`ready-for-agent`, `blocked`, `done`).
