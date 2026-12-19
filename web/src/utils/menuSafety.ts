/**
 * Pure rules for answering a terminal agent's menu from the phone (no React, so they can be
 * table-tested).
 */

/**
 * Options that grant a standing permission or do something hard to undo. Choosing one takes a
 * second tap.
 */
const RISKY_OPTION_PATTERNS: RegExp[] = [
  /\b(?:don'?t|do not|never)\s+ask\s+again\b/i,
  /\b(?:allow|approve|accept|run|trust)\s+always\b/i,
  /\balways\s+(?:allow|approve|accept|run|trust)\b/i,
  /\b(?:allow|approve|accept)\s+all\b/i,
  /\bfor\s+the\s+rest\s+of\b/i,
  /\b(?:for|during)\s+(?:this\s+|the\s+)?(?:entire\s+)?(?:session|project|workspace|repo(?:sitory)?)\b/i,
  /\bfor\s+all\s+(?:files|commands|tools|sessions|projects)\b/i,
  /\ballow-?list\b/i,
  /\bauto[- ]?(?:approve|accept|run)\b/i,
  /\byolo\b/i,
  /\bbypass\b/i,
  /\bforce[- ]?push\b/i,
  /\bgit\s+push\b/i,
  /\brm\s+-rf\b/i,
  /\bdelete\b/i,
  /\bdrop\b/i,
  /\breset\s+--hard\b/i,
];

export function isRiskyOptionLabel(label: string): boolean {
  return RISKY_OPTION_PATTERNS.some((re) => re.test(label));
}

/**
 * Question tools answered by a new user message (send_user_message),
 * so a tapped option can go as a prompt. The others (Claude AskUserQuestion, OpenCode question, Codex
 * request_user_input) wait in the agent's own picker and take the answer as their result: the option
 * panel answers a live one, while a prompt would be typed into that picker, or, once it is answered,
 * reach the agent as an unrelated new message.
 */
export function isQuestionAnsweredByPrompt(toolName: string): boolean {
  return /^send_user_message$/i.test(toolName.trim());
}

/**
 * Lines that tick on their own while a menu is up: a spinner frame, or the agent's activity line
 * (Working… / Thinking… / esc to interrupt / token and context counters).
 */
const STATUS_LINE_RE =
  /^[⠀-⣿✻✶✳✢✽·◐◓◑◒◴◵◶◷]|esc to (?:interrupt|cancel)|\btokens?\b|^[^\p{L}\p{N}]*(?:working|thinking|running|compacting|waiting|processing|loading)(?=[\s…(.:]|$)|\bcontext\b.*\d+\s*%|\d+\s*%\s*(?:left|used)\b/iu;

export function isStatusLikeLine(text: string): boolean {
  return STATUS_LINE_RE.test(text.trim());
}

/**
 * A menu body line as it counts for "is this still the same menu": a status line has its timers
 * and counters (and spinner frame) masked; any other line, such as the command being approved,
 * is kept exactly, numbers and all.
 */
export function menuDigestLine(text: string): string {
  const line = text.trim();
  if (!isStatusLikeLine(line)) return line;
  return maskVolatileText(line).replace(/^[^\p{L}\p{N}#]+/u, '').trim();
}

/**
 * Masks what changes on its own in a status line (elapsed times, clock times, percentages, token
 * counts). Only for status lines: see menuDigestLine.
 */
export function maskVolatileText(text: string): string {
  return text
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '#t')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/gi, '#t')
    .replace(/\b\d+(?:\.\d+)?\s*%/g, '#n')
    .replace(/\b\d+(?:\.\d+)?\s*[kKM]?\s*tokens?\b/gi, '#n')
    .replace(/\b\d+(?:\.\d+)?[kKM]\b/g, '#n');
}
