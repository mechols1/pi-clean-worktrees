# pi-clean-worktrees

A [Pi](https://pi.dev) package that adds a `/clean-worktrees` slash command.
It finds stale git worktrees and offers to remove the ones that are safe to delete, after showing exactly what will be deleted and why everything else is kept.

## Motivation

Agent sessions (Pi subagents, Claude Code, and similar tools) leave behind git worktrees.
Most of them belong to branches that were merged long ago and just take up space.
This command cleans them up without risking work in progress.

## Safety rules

A worktree is only offered for removal when all of these hold:

- It is not the repository's main worktree.
- It is not on a detached HEAD.
- It has no uncommitted changes, including untracked files.
- It has at least one commit.
- Its last commit is older than the age floor (default 7 days).
- Its branch is fully merged into the default branch (`origin/HEAD`, falling back to `main`, then `master`).

Everything else is kept, and the confirmation dialog tells you the totals before you approve.
Deletion uses plain `git worktree remove`, never `--force`.

## Install

```bash
pi install npm:pi-clean-worktrees
```

Or try it once without installing:

```bash
pi -e npm:pi-clean-worktrees
```

## Usage

Run `/clean-worktrees` inside any Pi session.
You get a confirmation dialog listing each stale worktree with its branch and age before anything is deleted.

## Configuration

Optional config file at `~/.pi/clean-worktrees.json`:

```json
{
	"scanRoots": ["~/code", "~/.claude/worktrees"],
	"minAgeDays": 7
}
```

- `scanRoots`: extra places to look for worktrees, in addition to the current repository.
A root inside a git repo scans that repo's worktrees.
Otherwise its direct children are checked for git worktrees.
- `minAgeDays`: minimum age of the last commit before a worktree is considered stale.

## How worktrees are found

1. The current repository, if cwd is inside one.
2. Each `scanRoots` entry that is itself inside a git repository.
3. The direct children of each `scanRoots` entry, checked one directory deep.

This covers worktrees created by Claude Code (`.claude/worktrees`) and Pi subagents, as well as manually created `git worktree` checkouts.

## Future ideas (not implemented)

- A prompt at session start when stale worktrees are found.
- A `--dry-run` argument that prints the report without a dialog.
