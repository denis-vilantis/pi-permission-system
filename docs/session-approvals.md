# Session-Scoped Approvals

When any permission resolves to `ask`, the permission dialog offers at least these four options:

```text
Yes | Yes, allow "<pattern>" for this session | No | No, provide reason
```

Selecting **Yes, allow "\<pattern\>" for this session** approves the current request and records the suggested wildcard pattern as a session rule.
Subsequent requests that match the pattern skip the prompt for the remainder of the session.

A file-access ask adds a fifth option — see [Grant direction](#grant-direction).

Session approvals are ephemeral — they are never persisted to disk and are cleared on `session_shutdown`.

## Grant Direction

The `path` and `external_directory` surfaces carry a read/write axis, and the two directions are independent permissions rather than tiers: a write grant does not imply a read.
When the gate can prove which direction a request needs — a `>` redirect proves a write, `cat` proves a read, the `read` tool proves a read — the session grant is recorded on that direction alone, which is what the prompt named.

That is least privilege, and it costs a second prompt in the read-after-write flow: approving `echo hello > /tmp/out.txt` grants a write, so a following `cat /tmp/out.txt` asks again.
So an ask whose paths all prove the **same** direction offers both widths:

```text
  (y) Yes
▶ (s) Yes, allow writes to "/tmp/*" for this session
  (b) Yes, allow reads and writes to "/tmp/*" for this session
  (n) No
  (r) No, provide reason
```

- **`s`** records the proven direction only (`external_directory_write` here).
  This is the default; a later read of the same path asks again.
- **`b`** records the bare family key (`external_directory`), which expands onto both directions — exactly the width a config key like `"external_directory": {"/tmp/*": "allow"}` has.
  A later read of the same path is covered.

The choice is opt-in per ask and never persisted.
Ignoring `b` grants no more than the prompt named.

`b` is offered only when one direction phrase describes the whole ask.
A command that proves a read of one path and a write of another (`cat /outside/a.ts > /elsewhere/b.ts`) records each path on its own direction and offers no width choice, because no single label would be true of both.
Surfaces with no capability axis — `bash`, `mcp`, `skill`, and the per-tool surfaces — never offer it.

Two paths in the **same** directory derive the same glob, so approving them at either width grants that directory what the prompt showed.

The review log records the width every session grant was taken at, as `sessionGrantWidth: "proven"` or `"family"`.

## Suggested Patterns

The suggested pattern is surface-specific:

| Surface                         | Example request              | Suggested session pattern |
| ------------------------------- | ---------------------------- | ------------------------- |
| bash                            | `git status --short`         | `git status *`            |
| mcp (qualified)                 | `exa:search`                 | `exa:*`                   |
| mcp (munged)                    | `exa_search`                 | `exa_*`                   |
| skill                           | `librarian`                  | `librarian`               |
| path                            | `src/.env`                   | `src/*`                   |
| tool with path (read, write, …) | `read` for `src/foo.ts`      | `src/*`                   |
| tool catch-all                  | `read` (no extractable path) | `*`                       |
| external_directory              | `/other/project/src/foo.ts`  | `/other/project/src/*`    |
| external_directory (directory)  | `ls /other/project`          | `/other/project/*`        |

A path that names an existing directory (`ls`, `find`, `grep`, or an extension tool's directory argument) is scoped to that directory, not its parent.
The approval records two rules — the directory itself and `<dir>/*` — so a repeated `ls` of the directory and every file beneath it are covered, while a sibling directory such as `/other/project-b` still asks.
The dialog names the pair by its contents glob, `"/other/project/*"`.
A path that does not exist yet, or a bash token whose base directory is unknown, keeps the parent-directory scope.

When a path ask proves no read/write direction (an extension tool, or `edit`), the session option names its scope as `Yes, allow access to "<pattern>" for this session`.

## Grant Scope

The pattern recorded by **Yes, allow "<pattern>" for this session** is anchored at the accessed path's own directory by default; `sessionApprovalScope` widens that anchor:

- `"parent-dir"` (default) — the accessed directory, or a file's parent directory.
- `"repo-root"` — the nearest ancestor holding a `.git` entry, so one grant covers a repository's working tree. A path with no repository ancestor falls back to `"parent-dir"`, so the approved path stays covered.
- A number — rise that many directories above the accessed directory (a file ask uses its parent), clamped at the filesystem root. `0` is `"parent-dir"`.

Widening changes only the pattern the dialog offers; the human still approves each session grant explicitly.

## Bash Arity Table

Bash pattern suggestions use a curated arity dictionary (`src/access-intent/bash/bash-arity.ts`) to determine how many tokens define the "human-understandable subcommand."
Longest matching prefix wins, so `npm run` (arity 3) takes precedence over `npm` (arity 2).
Unknown commands default to arity 1 (first word only).

| Example command       | Arity entry matched  | Suggested pattern     |
| --------------------- | -------------------- | --------------------- |
| `git checkout main`   | `git` → 2            | `git checkout *`      |
| `npm run dev`         | `npm run` → 3        | `npm run dev*`        |
| `npm install lodash`  | `npm` → 2            | `npm install *`       |
| `docker compose up`   | `docker compose` → 3 | `docker compose up *` |
| `rm -rf node_modules` | `rm` → 1             | `rm *`                |
| `mytool --verbose`    | (unknown) → 1        | `mytool *`            |

The arity table covers common CLI tools including git, npm/pnpm/yarn/bun, docker, cargo, go, kubectl, gh, and others.
To add an entry, open `src/access-intent/bash/bash-arity.ts` and add a key/arity pair to the `ARITY` object.
Put the most specific multi-word prefix first (e.g. `"npm run": 3`) before the shorter fallback (`"npm": 2`).

### Wrappers, floors, and inherited verdicts

Arity describes a command's own subcommand, so it is **never** applied to a wrapper unit.
A wrapper's arguments are the command that runs, not a subcommand a wildcard can summarise: offering `xargs *` or `timeout *` would approve every future call of the wrapper, and it would answer neither the floor nor the inner rule when the same command arrives again.

What the session option offers instead:

| Ask                                                   | Offered pattern                                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Inherited verdict (`floorExemption` set)               | Arity of the command that decided it — `timeout 60 uv run pytest` offers `uv run pytest*`      |
| Plain floor (`<indirection-bash-wrapper>`, `<opaque-bash-wrapper>`, an unparsed subtree), or any wrapper ask its own text decided | The exact command line — `xargs rm -rf build` offers `xargs rm -rf build`                      |
| A chain with more than one asking unit                 | One exact grant per asking unit                                                              |
| Any other bash ask                                     | The arity pattern above, unchanged                                                           |

The inherited row records a rule on the **deciding text** (`decidedUnit`), which is exactly what the wrapper's inner resolution consults on the next call.
The plain-floor row records the exact line, because a wildcard cannot name an argument list the reviewer never saw; durable breadth for a wrapper belongs in `permission.bash` rules or in [`bashWrappers`](configuration.md#declared-wrappers--bashwrappers), not in a session grant.
A forwarded ask whose deciding command is not on the wire offers its exact unit text instead — never a wrapper wildcard.
A wrapper whose own text raised the ask (a catch-all `"*": "ask"`, or an explicit `"timeout *": "ask"`) offers its exact line too; that grant is honest but can be ineffective for an execution modifier, because the modifier exemption is consulted only when the wrapper itself resolves to `allow`.
Durable relief for that case is a `permission.bash` rule on the inner command together with a wrapper allow, not a session grant.

## Review Log Entries

The review log records session approval decisions:

- `resolution: "approved_for_session"` — when the user approves with the session pattern
- `sessionGrantWidth: "proven" | "family"` — beside it, the direction width the grant was recorded at (see [Grant direction](#grant-direction))
- `resolution: "session_approved"` — when a later request is matched by an existing session rule

## Permission Prompt Summaries

When a tool permission resolves to `ask`, the prompt is designed to be readable enough for an informed approval decision:

- `bash` prompts show the command and matched bash pattern when available.
- `mcp` prompts show the derived MCP target and matched rule when available.
- Built-in file tools show concise summaries, such as the target path and edit/write line counts, instead of raw multiline JSON.
- Unknown or third-party extension tools show a bounded single-line JSON preview of the input so users are not asked to approve a blind tool name.

Example edit approval prompt:

```text
Current agent requested tool 'edit' for '.gitignore' (1 replacement: edit #1 replaces 5 lines with 2 lines). Allow this call?
```
