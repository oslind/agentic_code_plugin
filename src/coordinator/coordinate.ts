/**
 * The coordinator's own skill, "coordinate": how it plans a request as tasks, reviews a sub-agent's result, and
 * writes its final reply. A skill like the two task skills (coordinator/brief.ts): a name, a description and a
 * text, listed under Settings > Skills, and replaced by a skill of the user's own with the same name.
 *
 * Why (Oskar, 2026-12-10, after ten attempts at the comparison task on a model of 8B at 8k): "What about adding
 * another skill, one for the coordinator?" The sub-agents had been given their work as a skill since attempt 8;
 * the coordinator's own steps were rules spread over fixed prompts in code. Attempts 8 to 10 lost the most on
 * code tasks planned before the report they were to follow existed, and on reviews that accepted reports the
 * drafts did not show.
 *
 * The skill's text is in parts, one "## " heading each. A step is given only its own part, so the review does not
 * pay for the planning steps: "Plan" goes to the planner together with "The request", where {{request}} stands for
 * the request; "Review" goes to the review of a sub-agent's result; "Final reply" to the reply at the end of a
 * run. What stands before the first heading goes to every step. A skill of the user's own with none of the three
 * headings is one text, given whole to every step. One with some of them gives a step without a part of its own
 * nothing. The planner always gets the request: a skill whose plan has no {{request}} gets it in front.
 *
 * The text is trusted, as a built-in or the user's own skill is: a project's file is never taken here, whatever
 * its name (the catalog renames it, and a skill that came from the project is passed over).
 */
import { builtinSkills } from "../skills/builtin";
import { SkillCatalog } from "../skills/catalog";
import { COORDINATE_SKILL, Skill } from "../skills/skill";

/** The coordinator's steps that its skill has a part for. */
export type CoordinatePart = "plan" | "review" | "final reply";

/** The heading of each step's part, in lower case. */
const HEADING: Record<CoordinatePart, string> = { plan: "plan", review: "review", "final reply": "final reply" };
/** The part that holds the request, given with the plan. */
const REQUEST = "the request";

/** The coordinator's skill: the user's own skill named "coordinate" where the catalog has one, else the built-in one. */
export function coordinateSkill(catalog?: SkillCatalog): Skill {
  const own = catalog?.get(COORDINATE_SKILL);
  return own && own.source !== "project" ? own : builtinSkills().find((s) => s.name === COORDINATE_SKILL)!;
}

/** A skill's text split at its "## " headings: what stands before the first, and each part (heading included) by its heading in lower case. */
function partsOf(body: string): { lead: string; parts: Map<string, string> } {
  const lead: string[] = [];
  const parts = new Map<string, string[]>();
  let current = lead;
  for (const line of body.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)?.[1]?.toLowerCase();
    if (heading !== undefined) {
      // A heading that comes twice adds to its first part.
      current = parts.get(heading) ?? [];
      parts.set(heading, current);
    }
    current.push(line);
  }
  return { lead: lead.join("\n").trim(), parts: new Map([...parts].map(([k, v]) => [k, v.join("\n").trim()])) };
}

/**
 * The part of the coordinator's skill for one step, with the request written in where {{request}} stands (each
 * place filled once, so a request that holds "{{request}}" changes nothing). Undefined when the skill has nothing
 * for that step. The plan's text always holds the request. The same skill, step and request give the same text.
 */
export function coordinatePart(part: CoordinatePart, request: string, catalog?: SkillCatalog): string | undefined {
  const body = coordinateSkill(catalog).body;
  const { lead, parts } = partsOf(body);
  const split = Object.values(HEADING).some((h) => parts.has(h));
  const own = parts.get(HEADING[part]);
  if (split && own === undefined) return undefined;
  const text = split ? [lead, part === "plan" ? parts.get(REQUEST) : undefined, own].filter((t): t is string => !!t?.trim()).join("\n\n") : body.trim();
  const holdsRequest = /\{\{\s*request\s*\}\}/.test(text);
  const filled = text.replace(/\{\{\s*request\s*\}\}/g, () => request.trim());
  if (part === "plan" && !holdsRequest) return `Request:\n${request.trim()}\n\n${filled}`.trim();
  return filled.trim() || undefined;
}
