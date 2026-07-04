/**
 * set-skill-model — make Pi skills honor the `model:` frontmatter, Claude-Code style.
 *
 * 1. Startup validation + report. On startup / `/reload` / session replacement,
 *    scan every discovered skill, resolve its `model:` frontmatter against the
 *    model catalog, and post one `notify` summary: "Skill models: N ok · M broken".
 *    Broken entries (model not in the catalog — typo / deprecated id) are listed.
 *    Auth is NOT checked here: OAuth tokens load/refresh after startup, so an
 *    auth check at this point would false-positive on subscription/OAuth models.
 *
 * 2. Per-skill model switch at invocation. When `/skill:<name>` is typed, switch
 *    the main session to that skill's `model:` before the turn runs. Auth is
 *    enforced here via `pi.setModel()`, which uses the exact same check a normal
 *    conversation uses — so a model that works in conversation always runs.
 *
 * 3. No fallback — fail by design. If a skill's model can't be resolved or
 *    `pi.setModel()` reports no auth, the extension blocks the skill from running
 *    (`{ action: "handled" }`) and tells the user why. It never silently
 *    downgrades the model.
 *
 * Subagent models are unaffected (they resolve in their own `pi --model` subprocess).
 */
import { readFileSync } from "node:fs";
import {
	parseFrontmatter,
	type ExtensionAPI,
	type ExtensionContext,
	type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import type { Model, Api } from "@earendil-works/pi-ai";

const SKILL_PREFIX = "/skill:";
const MAX_BROKEN_DISPLAY = 5;

type Reason = "not-found";

interface ResolveResult {
	model?: Model<Api>;
	reason?: Reason;
}

interface SkillEntry {
	/** Skill name without the `skill:` prefix, e.g. "prd". */
	name: string;
	/** Absolute path to the SKILL.md file. */
	filePath: string;
	/** Raw `model:` frontmatter value, if present. */
	modelValue?: string;
}


/**
 * Resolve a frontmatter `model:` value to a model present in the catalog.
 * Does NOT check auth — auth is enforced at runtime via `pi.setModel()`,
 * which is the same check a normal conversation uses and avoids false
 * positives on OAuth/subscription models whose tokens load after startup.
 *
 * Accepted forms:
 *   - "provider/id"      → exact match
 *   - "id" / "pattern"   → case-insensitive substring match on id or name
 *   - any of the above with an optional ":thinking" suffix, which is parsed
 *     but not applied (reserved for future thinking-level support)
 */
function resolveModelValue(value: string, all: Model<Api>[]): ResolveResult {
	let v = value.trim();
	// Strip optional thinking-level suffix (e.g. "provider/id:high").
	const colon = v.indexOf(":");
	if (colon >= 0) v = v.slice(0, colon).trim();

	let model: Model<Api> | undefined;
	if (v.includes("/")) {
		const slash = v.indexOf("/");
		const provider = v.slice(0, slash).trim();
		const id = v.slice(slash + 1).trim();
		if (provider && id) {
			model = all.find((m) => m.provider === provider && m.id === id);
		}
	}
	if (!model) {
		const needle = v.toLowerCase();
		if (needle) {
			model = all.find(
				(m) =>
					m.id.toLowerCase().includes(needle) ||
					m.name.toLowerCase().includes(needle),
			);
		}
	}
	if (!model) return { reason: "not-found" };
	return { model };
}

/**
 * Enumerate skills known to pi and read each SKILL.md's `model:` frontmatter.
 * Reads files fresh so edits made mid-session (before `/reload`) are picked up
 * at invocation time.
 */
function buildSkillEntries(commands: SlashCommandInfo[]): SkillEntry[] {
	const entries: SkillEntry[] = [];
	for (const cmd of commands) {
		if (cmd.source !== "skill") continue;
		const filePath = cmd.sourceInfo?.path;
		if (!filePath) continue;
		const name = cmd.name.startsWith("skill:") ? cmd.name.slice(6) : cmd.name;

		let modelValue: string | undefined;
		try {
			const content = readFileSync(filePath, "utf-8");
			const { frontmatter } = parseFrontmatter<Record<string, string>>(content);
			modelValue = frontmatter?.model?.trim() || undefined;
		} catch {
			// Unreadable skill file — skip it; nothing to validate.
			continue;
		}
		entries.push({ name, filePath, modelValue });
	}
	return entries;
}

/**
 * Startup / reload validation report. Posts one `notify` summarizing which
 * skills' `model:` values resolve to a model in the catalog. Uses the `info`
 * level when everything resolves and the `warning` level only when one or
 * more don't.
 */
function report(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	if (!ctx.modelRegistry) return;

	const all = ctx.modelRegistry.getAll();

	let commands: SlashCommandInfo[];
	try {
		commands = pi.getCommands();
	} catch {
		// Runtime not ready yet (e.g. commands not initialized). Skip silently;
		// the per-invocation path still enforces models at runtime.
		return;
	}

	const configured = buildSkillEntries(commands).filter((e) => e.modelValue);
	if (configured.length === 0) return;

	const ok: string[] = [];
	const broken: Array<{ skill: string; value: string }> = [];

	for (const entry of configured) {
		const result = resolveModelValue(entry.modelValue!, all);
		if (result.model) {
			ok.push(entry.name);
		} else {
			broken.push({ skill: entry.name, value: entry.modelValue! });
		}
	}

	// Level: info when everything resolves, warning only when something doesn't.
	// (Pi renders "Warning: <msg>" for the warning level and a plain dim line
	// for info — so the prefix you see is determined by the level we pass here.)
	const level = broken.length === 0 ? "info" : "warning";

	let body: string;
	if (broken.length === 0) {
		body = `Checked ${configured.length} skill${configured.length > 1 ? "s" : ""} — all models resolve.`;
	} else if (broken.length === 1) {
		const b = broken[0];
		body = `Checked ${configured.length} skill${configured.length > 1 ? "s" : ""}. The "${b.skill}" skill references model "${b.value}", which isn't in your model list.`;
	} else {
		const lines = broken
			.slice(0, MAX_BROKEN_DISPLAY)
			.map((b) => `  "${b.skill}" — model "${b.value}" not found`);
		body = `Checked ${configured.length} skills. ${broken.length} reference a model that isn't in your model list:\n${lines.join("\n")}`;
		if (broken.length > MAX_BROKEN_DISPLAY) {
			body += `\n  …and ${broken.length - MAX_BROKEN_DISPLAY} more`;
		}
	}

	ctx.ui.notify(body, level);
}

export default function (pi: ExtensionAPI) {
	// Startup / reload / session-replacement report. resources_discover fires
	// last in each startup path, so skills are loaded by then. We defer with
	// setTimeout(0) so getCommands() / modelRegistry are fully populated.
	let reportTimer: ReturnType<typeof setTimeout> | undefined;
	const scheduleReport = (ctx: ExtensionContext) => {
		if (reportTimer) clearTimeout(reportTimer);
		reportTimer = setTimeout(() => {
			reportTimer = undefined;
			try {
				report(pi, ctx);
			} catch {
				/* never let the report crash startup */
			}
		}, 0);
	};

	pi.on("resources_discover", (_event, ctx) => {
		scheduleReport(ctx);
	});

	// Per-skill model switch at invocation. The `input` event fires after
	// extension commands but before skill expansion, so we can set the model
	// (or block the skill) before the turn runs.
	pi.on("input", async (event, ctx) => {
		// Don't intercept extension-injected messages.
		if (event.source === "extension") return { action: "continue" };

		const text = event.text ?? "";
		if (!text.startsWith(SKILL_PREFIX)) return { action: "continue" };

		const rest = text.slice(SKILL_PREFIX.length);
		const spaceIndex = rest.search(/\s/);
		const skillName = spaceIndex === -1 ? rest : rest.slice(0, spaceIndex);
		if (!skillName) return { action: "continue" };

		let commands: SlashCommandInfo[];
		try {
			commands = pi.getCommands();
		} catch {
			return { action: "continue" };
		}

		const entry = buildSkillEntries(commands).find((e) => e.name === skillName);
		// Unknown skill or a skill with no `model:` — let pi handle normally.
		if (!entry || !entry.modelValue) return { action: "continue" };

		const all = ctx.modelRegistry.getAll();
		const resolved = resolveModelValue(entry.modelValue, all);

		if (!resolved.model) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Cannot run /skill:${skillName} — model "${entry.modelValue}" not found. Fix the skill's "model:" frontmatter.`,
					"error",
				);
			}
			// Fail by design: do not run the skill on a different model.
			return { action: "handled" };
		}

		// Auth check: same predicate a normal conversation uses (hasConfiguredAuth).
		// A model that works in conversation will always pass here; a model with
		// truly no auth is blocked rather than silently downgraded.
		const switched = await pi.setModel(resolved.model);
		if (!switched) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Cannot run /skill:${skillName} — model "${entry.modelValue}" has no API key (run /login).`,
					"error",
				);
			}
			return { action: "handled" };
		}

		if (ctx.hasUI) {
			ctx.ui.notify(
				`/skill:${skillName} → ${resolved.model.provider}/${resolved.model.id}`,
				"info",
			);
		}
		return { action: "continue" };
	});
}
