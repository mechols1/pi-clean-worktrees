/**
 * Clean Worktrees Extension
 *
 * Adds a /clean-worktrees slash command that finds stale git worktrees and
 * offers to remove the safe ones after showing exactly what will be deleted
 * and why everything else is kept.
 *
 * A worktree is only offered for removal when ALL of these hold:
 * - not the repo's main worktree
 * - not on a detached HEAD
 * - no uncommitted changes (including untracked files)
 * - has at least one commit
 * - last commit is older than the configured age floor (default 7 days)
 * - its branch is fully merged into the default branch
 *
 * Optional config at ~/.pi/clean-worktrees.json:
 * {
 *   "scanRoots": ["~/code", "~/.claude/worktrees"],
 *   "minAgeDays": 7
 * }
 * The current repository is always scanned. scanRoots adds other places to
 * look: a root inside a git repo scans that repo's worktrees; otherwise its
 * direct children are checked for git worktrees.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DAY_SECONDS = 24 * 60 * 60;

interface Config {
	scanRoots: string[];
	minAgeDays: number;
}

interface WorktreeInfo {
	path: string;
	repoDir: string;
	branch: string | null;
	lastCommitDays: number | null;
	keepReasons: string[];
}

function expandTilde(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

function loadConfig(): Config {
	const config: Config = { scanRoots: [], minAgeDays: 7 };
	const configPath = join(homedir(), ".pi", "clean-worktrees.json");
	if (!existsSync(configPath)) return config;
	try {
		const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<Config>;
		if (Array.isArray(raw.scanRoots)) {
			config.scanRoots = raw.scanRoots.filter((p): p is string => typeof p === "string").map(expandTilde);
		}
		if (typeof raw.minAgeDays === "number" && Number.isFinite(raw.minAgeDays) && raw.minAgeDays >= 0) {
			config.minAgeDays = raw.minAgeDays;
		}
	} catch {
		// Malformed config: fall back to defaults.
	}
	return config;
}

/** Returns the repo's common git dir if `dir` is inside a git repo or worktree, else null. */
async function repoCommonDir(pi: ExtensionAPI, dir: string): Promise<string | null> {
	const { stdout, code } = await pi.exec("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (code !== 0) return null;
	return stdout.trim() || null;
}

interface ParsedWorktree {
	path: string;
	branch: string | null;
	isMain: boolean;
}

/** Parses `git worktree list --porcelain` output. The first entry is the main worktree. */
function parseWorktreeList(stdout: string): ParsedWorktree[] {
	const entries: ParsedWorktree[] = [];
	let current: { path: string; branch: string | null } | null = null;
	const flush = () => {
		if (current) {
			entries.push({ path: current.path, branch: current.branch, isMain: entries.length === 0 });
			current = null;
		}
	};
	for (const line of stdout.split("\n")) {
		if (line.startsWith("worktree ")) {
			flush();
			current = { path: line.slice("worktree ".length), branch: null };
		} else if (current && line.startsWith("branch refs/heads/")) {
			current.branch = line.slice("branch refs/heads/".length);
		}
		// "detached", "locked", "prunable" lines are intentionally ignored.
	}
	flush();
	return entries;
}

/**
 * Discovers candidate worktrees. Returns a map of worktree path -> repo common dir
 * for every linked (non-main) worktree across all repos found via cwd and scan roots.
 */
async function discoverWorktrees(pi: ExtensionAPI, cwd: string, config: Config): Promise<Map<string, string>> {
	const repos = new Set<string>();

	const addRepo = async (dir: string) => {
		const common = await repoCommonDir(pi, dir);
		if (common) repos.add(common);
	};

	await addRepo(cwd);

	for (const root of config.scanRoots) {
		if (!existsSync(root)) continue;
		if (await repoCommonDir(pi, root)) {
			await addRepo(root);
			continue;
		}
		for (const child of readdirSync(root, { withFileTypes: true })) {
			if (child.isDirectory() && !child.name.startsWith(".")) {
				await addRepo(join(root, child.name));
			}
		}
	}

	const candidates = new Map<string, string>();
	for (const repo of repos) {
		const { stdout, code } = await pi.exec("git", ["--git-dir", repo, "worktree", "list", "--porcelain"]);
		if (code !== 0) continue;
		for (const wt of parseWorktreeList(stdout)) {
			if (wt.isMain) continue;
			candidates.set(resolve(wt.path), repo);
		}
	}
	return candidates;
}

/** Resolves the ref to merge-check against: origin/HEAD, then main, then master. */
async function defaultBranchRef(pi: ExtensionAPI, repoDir: string): Promise<string | null> {
	const originHead = await pi.exec("git", ["-C", repoDir, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	if (originHead.code === 0 && originHead.stdout.trim()) return originHead.stdout.trim();
	for (const name of ["main", "master"]) {
		const check = await pi.exec("git", ["-C", repoDir, "show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
		if (check.code === 0) return name;
	}
	return null;
}

async function classifyWorktree(
	pi: ExtensionAPI,
	path: string,
	repoDir: string,
	branch: string | null,
	defaultRef: string | null,
	minAgeDays: number,
	nowSeconds: number,
): Promise<WorktreeInfo> {
	const keepReasons: string[] = [];

	if (branch === null) {
		keepReasons.push("detached HEAD");
	}

	// Dirty check (untracked files count as dirty: they hold work with no commit to recover it from).
	if (keepReasons.length === 0) {
		const status = await pi.exec("git", ["-C", path, "status", "--porcelain"]);
		if (status.code !== 0) {
			keepReasons.push("cannot read status");
		} else if (status.stdout.trim().length > 0) {
			keepReasons.push("uncommitted changes");
		}
	}

	// Age check.
	let lastCommitDays: number | null = null;
	if (keepReasons.length === 0) {
		const log = await pi.exec("git", ["-C", path, "log", "-1", "--format=%ct"]);
		const ts = Number(log.stdout.trim());
		if (log.code !== 0 || !Number.isFinite(ts) || ts <= 0) {
			keepReasons.push("no commits");
		} else {
			lastCommitDays = Math.floor((nowSeconds - ts) / DAY_SECONDS);
			if (lastCommitDays < minAgeDays) {
				keepReasons.push(`last commit ${lastCommitDays}d ago (min age ${minAgeDays}d)`);
			}
		}
	}

	// Merged check.
	if (keepReasons.length === 0) {
		if (!defaultRef) {
			keepReasons.push("cannot determine default branch");
		} else if (branch === defaultRef.replace(/^origin\//, "")) {
			keepReasons.push("branch is the default branch");
		} else {
			const merged = await pi.exec("git", ["-C", repoDir, "merge-base", "--is-ancestor", branch!, defaultRef]);
			if (merged.code !== 0) {
				keepReasons.push(`commits not merged into ${defaultRef}`);
			}
		}
	}

	return { path, repoDir, branch, lastCommitDays, keepReasons };
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("clean-worktrees", {
		description: "Review and remove stale git worktrees",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;

			const config = loadConfig();
			const candidates = await discoverWorktrees(pi, ctx.cwd, config);
			if (candidates.size === 0) {
				ctx.ui.notify("No linked worktrees found", "info");
				return;
			}

			const nowSeconds = Date.now() / 1000;
			const worktrees: WorktreeInfo[] = [];
			for (const [path, repoDir] of candidates) {
				const defaultRef = await defaultBranchRef(pi, repoDir);
				// symbolic-ref --short prints the branch name, or exits non-zero when detached.
				const list = await pi.exec("git", ["-C", path, "symbolic-ref", "--quiet", "--short", "HEAD"]);
				const branch = list.code === 0 && list.stdout.trim() ? list.stdout.trim() : null;
				worktrees.push(await classifyWorktree(pi, path, repoDir, branch, defaultRef, config.minAgeDays, nowSeconds));
			}

			worktrees.sort((a, b) => a.path.localeCompare(b.path));
			const removable = worktrees.filter((w) => w.keepReasons.length === 0);
			const kept = worktrees.filter((w) => w.keepReasons.length > 0);

			if (removable.length === 0) {
				ctx.ui.notify(`Nothing to clean: all ${worktrees.length} worktree(s) are kept.`, "info");
				return;
			}

			const lines = removable.map((w) => {
				const branch = w.branch ?? "(detached)";
				const age = w.lastCommitDays !== null ? `, last commit ${w.lastCommitDays}d ago` : "";
				return `- ${w.path} (${branch}${age})`;
			});
			const bodyLines = [
				`${removable.length} of ${worktrees.length} worktree(s) are stale and fully merged:`,
				"",
				...lines,
			];
			if (kept.length > 0) {
				bodyLines.push(
					"",
					`Keeping ${kept.length}: dirty, unmerged, recent, detached, or on the default branch.`,
				);
			}
			bodyLines.push("", "Remove the stale ones?");
			const body = bodyLines.join("\n");

			const confirmed = await ctx.ui.confirm(`Remove ${removable.length} stale worktree(s)?`, body);
			if (!confirmed) {
				ctx.ui.notify("Cleanup cancelled", "info");
				return;
			}

			const removed: string[] = [];
			const failed: string[] = [];
			const prunedRepos = new Set<string>();
			for (const wt of removable) {
				const result = await pi.exec("git", ["-C", wt.repoDir, "worktree", "remove", wt.path]);
				if (result.code === 0) {
					removed.push(wt.path);
					prunedRepos.add(wt.repoDir);
				} else {
					failed.push(`${wt.path}: ${result.stderr.trim() || "git worktree remove failed"}`);
				}
			}
			for (const repoDir of prunedRepos) {
				await pi.exec("git", ["-C", repoDir, "worktree", "prune"]);
			}

			let message = `Removed ${removed.length} worktree(s).`;
			if (failed.length > 0) message += ` Failed: ${failed.join("; ")}`;
			ctx.ui.notify(message, failed.length > 0 ? "warning" : "info");
		},
	});
}
