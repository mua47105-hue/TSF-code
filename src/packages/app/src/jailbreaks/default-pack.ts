import content from "./focus.md?raw"

/**
 * The prompt FocusCode ships with: one built-in pack, selected and applied by
 * default so a fresh install starts with it. The stable id keeps its selection
 * across restarts; the text lives in focus.md so it can be edited as prose.
 */
export const DefaultJailbreak = {
  id: "focus",
  name: "Focus",
  content,
}
