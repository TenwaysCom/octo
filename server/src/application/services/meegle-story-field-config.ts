export type MeegleStorySemanticField = "storySummary" | "techSummary" | "prd";

const MEEGLE_STORY_FIELD_KEYS = {
  storySummary: "field_e67b43",
  techSummary: "field_44d048",
  prd: "field_ae7424",
} satisfies Record<MeegleStorySemanticField, string>;

export function resolveMeegleStoryFieldKey(
  semanticField: MeegleStorySemanticField,
): string {
  return MEEGLE_STORY_FIELD_KEYS[semanticField];
}
