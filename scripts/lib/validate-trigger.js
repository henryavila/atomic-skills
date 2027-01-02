/** Hosts cut a long skill list: the agent is sure to read only this much of a description. */
export const TRIGGER_WINDOW = 130;
const TRIGGER_REGEX = /\bUse (?:when|before|after|to|for) \S.{19,}/;

/** The description says when to use the skill inside its first TRIGGER_WINDOW characters. */
export function validateTrigger(entry, issues) {
  if (typeof entry?.description !== 'string') return;
  if (TRIGGER_REGEX.test(entry.description.slice(0, TRIGGER_WINDOW))) return;
  issues.push(
    `description must say when to use the skill ("Use when|before|after|to|for ...", ` +
      `20 characters of it or more) in its first ${TRIGGER_WINDOW} characters`
  );
}
