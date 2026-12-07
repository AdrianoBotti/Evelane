// The starter kit, embedded in the binary so `evelane init` needs no checkout:
// the agent skill and the board workflow template. The agent definitions are
// here only so init can recognise (and remove) user-level copies of the
// project-scoped ones that older installs left. src/kit/kit.test.ts fails when a file is added to skills/evelane/
// or agents/ without being listed here.
import skillMd from "../../skills/evelane/SKILL.md" with { type: "text" };
import referenceMd from "../../skills/evelane/reference.md" with { type: "text" };
import implementerMd from "../../agents/implementer.md" with { type: "text" };
import reviewerMd from "../../agents/reviewer.md" with { type: "text" };
import uiReviewerMd from "../../agents/ui-reviewer.md" with { type: "text" };
import workflowMd from "../../templates/board-workflow.md" with { type: "text" };

export const SKILL_NAME = "evelane";

// The skill folder's files, by name.
export const SKILL_FILES: Record<string, string> = {
  "SKILL.md": skillMd,
  "reference.md": referenceMd,
};

// agents/*.md, by file name.
export const AGENT_SOURCES: Record<string, string> = {
  "implementer.md": implementerMd,
  "reviewer.md": reviewerMd,
  "ui-reviewer.md": uiReviewerMd,
};

export const WORKFLOW_TEMPLATE: string = workflowMd;
