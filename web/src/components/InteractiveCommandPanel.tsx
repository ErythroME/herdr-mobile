import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CornerDownLeft, Loader2, Terminal, X } from 'lucide-react';
import { useDesktopControls } from '../hooks/useDesktopControls';
import { isRiskyOptionLabel, menuDigestLine } from '../utils/menuSafety';
import { codexFollowUp } from '../../../server/src/codex-follow-up';

export interface ActiveSlashCommand {
  command: string;
  sentAt: number;
  baselineClean: string;
}

export type InteractivePanelItem =
  | { kind: 'header'; text: string }
  | { kind: 'subtitle'; text: string }
  | { kind: 'tabs'; tabs: string[]; hasArrows: boolean }
  | {
      kind: 'option';
      optionIndex: number;
      label: string;
      description?: string;
      isSelected: boolean;
      isCurrent: boolean;
      isCheckbox: boolean;
      raw: string;
    }
  | { kind: 'scroll'; direction: 'up' | 'down'; label?: string; extraCount?: number }
  | { kind: 'effort'; text: string }
  | { kind: 'hint'; text: string }
  | { kind: 'text'; text: string };

export interface InteractivePanelData {
  title: string;
  lines: string[];
  items: InteractivePanelItem[];
  optionCount: number;
  selectedOptionIndex: number;
  isInteractive: boolean;
  supportsSessionOnlyKey: boolean;
  supportsSpaceToggle: boolean;
  waiting: boolean;
  isAutoDetected: boolean;
  signature: string;
}

// eslint-disable-next-line no-control-regex
const STRAY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PURE_BORDER_RE =
  /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃║╹╻╸╺╵╷|▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟▔▁\-_=~·•*]+$/;
const COPILOT_TAB_BAR_RE =
  /^Current\s{2,}Sessions(?:\s{2,}Issues|\s{2,}Pull requests|\s{2,}Gists|\b)/i;
const TUI_PLACEHOLDER_PROMPT_RE =
  /^[❯›>$]?\s*(?:Type your message|Ask\s+(?:[A-Za-z]+\s+to\s+do\s+)?anything[….!]*|Ask\s+(?:Codex|Claude|Copilot|Gemini|Pi|OpenCode)\b|Ask a question|Send a message|Enter (?:a |your )?(?:message|prompt)|Try\s+"|@path\/to\/file)/i;
const BARE_PROMPT_RE = /^[❯›>$]\s*$/;

const INTERACTIVE_HEADER_RE =
  /^(?:Select|Choose|Pick|Switch)\s+(?:a\s+)?(?:model|models|reasoning|effort|provider|theme|session|conversation|thread|permission|permissions|approval|approvals|agent|auth)\b|^(?:Resume|Fork)\s+(?:a\s+previous\s+)?session\b|^[A-Za-z][A-Za-z0-9 _-]{0,24}\s+needs\s+(?:information|input|your\s+input|confirmation)\b|^Select\s+Model\s+and\s+Effort\b|^Model\s+Selection\b|^Help(?:\s|$)|^Keyboard\s+shortcuts\b|^Hotkeys\b|^Session\s+(?:cost|status|usage)\b|^Context\s+Usage\b|^MCP\s+servers?\b|^Settings\b|^Permissions\b|^Connect\s+a?\s*provider\b|^Do\s+you\s+want\s+to\b|^Would\s+you\s+like\s+to\b|^Allow\s+|^Confirm\b|^(?:Bash command|Edit file|Write file|Read file|Create file|Delete file|Run command|MCP tool)\b/i;

const PERMISSION_CONFIRM_HEADER_RE =
  /^(?:Do\s+you\s+want\s+to|Would\s+you\s+like\s+to|Allow\s+|Confirm\b)/i;

const INTERACTIVE_HINT_RE =
  /\benter\s+(?:to\s+)?(?:select|confirm|accept|session|resume|fork|open|set\s+as\s+default)\b|\besc\s+(?:to\s+)?(?:back|cancel|exit|close)\b|\besc\/enter\b|(?:^|\s)↑\/↓(?:\s|$)|\buse\s+arrow\s+keys\b|\bpress\s+esc\b|\bpress\s+ctrl\+p\s+to\s+see\s+all\s+available\s+actions\b|\bnavigate\s*·\s*enter\b|\bs\s+to\s+use\s+this\s+session\s+only\b/i;

const EFFORT_SLIDER_RE =
  /(?:^[◐◑◒◓◉○●▌▍▎▏]\s+.*effort\b|←\s*[\/·]?\s*→|\bto\s+adjust\b.*\beffort\b|\beffort\b.*←\s*[\/·]?\s*→|[▌▍▎▏]{2,})/i;

const PROGRESS_DIVIDER_RE = /^[─━═┄┅┈┉]{4,}\s*(\S.*?\S)\s*[─━═┄┅┈┉]*$/;

const MORE_ITEMS_SCROLL_RE = /^(?:…|\.{3})\s*\+(\d+)\s+(\w+)/i;

const INTERACTIVE_MENU_SIGNAL_RE =
  /^(?:→|❯|›|▸|►|●)\s+(?:\d+\.\s+\S+|\S+(?:.*(?:✓|✔|\(current\)|\(default\)|\(recommended\))|\s+\[[^\]]+\]))|^Model Name:\s*\S+|^(?:Select|Choose|Pick|Switch)\s+(?:a\s+)?(?:model|models|reasoning|effort|provider|theme|session|conversation|thread|permission|approval)\b|^(?:Resume|Fork)\s+(?:a\s+previous\s+)?session\b|^[A-Za-z][A-Za-z0-9 _-]{0,24}\s+needs\s+(?:information|input|your\s+input|confirmation)\b|\benter\s+(?:to\s+)?(?:select|confirm|accept|session|resume|fork|open|set\s+as\s+default)\b|\besc\/enter\b|(?:^|\s)↑\/↓\s+(?:(?:to\s+)?(?:navigate|select|move)|browse)\b|\b(?:press\s+)?esc\s+(?:to\s+)?(?:cancel|back)\b|\bpress\s+ctrl\+p\s+to\s+see\s+all\s+available\s+actions\b/i;

const TERMINAL_STATUS_FOOTER_RE =
  /^(?:\$[\d.]+\s*\([^)]*\)\s*)?\d+(?:\.\d+)?%\/\d+[kKmM]?\s*\([^)]*\)|^~\s+\d+\.\d+\.\d+$|^~$|^~[/\\]\S*$|\bbypass permissions on\b|\bshift\+tab to cycle\b|\|\s*Context\s+\d+[kKmM]?\s*\(\d+%\)|^\[OMC#|\bctx:\[|\bpayload est\s*~|\bconsider \/compact\b|^branch:\S|\bInteractive\s*·\s*Manual Approval\b|\bctrl\+t show reasoning\b|\bSession:\s*[\d.]+\s*AIC\b|\bnew task\?\s*\/clear\b|\btab\s+agents\b.*\bctrl\+p\b|\bno sandbox\b|\bworkspace\s*\(\/directory\)|^\d+\s+tasks?\s*\(\d+\s+done|Scroll wheel is sending arrow keys|\?\s+for\s+shortcuts\b|←\s+for\s+agents\b|\bf2\s+to\s+view\b|\b\d+\s+warnings?\s*·\s*f2\b|\b(?:low|medium|high|xhigh|max)\s*·\s*(?:~(?:[/\\]|\s|$)|[A-Za-z]:[/\\]|\/)|\b\d+%\s+(?:context\s+)?left\b|^↓\s*Back\s+to\s+bottom\b|^Earlier\s+messages\s+available\b/i;

const ASK_USER_TAB_STRIP_RE =
  /^(?:[←→]\s*)?[☐☑]\s+|^(?:[←→]\s+[✓✔]\s+|[✓✔]\s+\S+(?:\s+\S+)*\s{2,}[☐☑✓✔]\s+)|\bSubmit\s+answers\b/i;
const LOOKS_LIKE_UNNUMBERED_OPTION_RE =
  /(?:✓|✔|\[[^\]]+\]|\((?:current|default|recommended|active|anthropic|openai|google|github|copilot|bedrock|vertex)\)|^(?:claude|gpt|o[134]|gemini|deepseek|llama|qwen|mistral|sonnet|opus|haiku|codex)[\s._/-]|^(?:anthropic|openai|google|azure|bedrock|vertex|openrouter|xai|deepseek|groq|ollama|mistral|cohere)\/)/i;

const PICKER_CURSOR_EVIDENCE_RE =
  /^(?:→|❯|›|▸|►|●)\s+(?:\d+\.\s+\S+|.*(?:✓|✔|\(current\)|\(default\)|\(recommended\)|\(active\)|\[[^\]]+\]))/i;

const HORIZONTAL_DIVIDER_RE = /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘╔╗╚╝▔▁]{8,}/;
const MENU_CURSOR_LINE_RE = /^(?:❯|›|→|▸|►|●)\s+(.+)$/;
const INLINE_SCROLL_NUMBERED_RE = /^([↑↓])\s+(\d+\.\s+\S.*)$/;
const NUMBERED_OPTION_RE = /^(?:[↑↓]\s+)?\d+\.\s+\S+/;
const COMMAND_ECHO_PREFIX_RE = /^(?:❯|›|>|\$)\s*\/[a-zA-Z0-9_.:-]+/;

function isShellBootstrap(line: string, brand: string): boolean {
  if (
    /^Windows PowerShell\b/i.test(line) ||
    /^PowerShell\s+7\b/i.test(line) ||
    /^Copyright\s*\(C\)\s*Microsoft\b/i.test(line) ||
    /^Install the latest PowerShell\b/i.test(line) ||
    /^Try the new cross-platform PowerShell\b/i.test(line) ||
    /^Loading personal and system profiles\b/i.test(line)
  ) {
    return true;
  }
  const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const agentPat = `(?:claude|codex|copilot|gemini|opencode|cursor|cursor-agent|kimi|qwen|grok|devin|cline|droid|amp|kiro|pi|kilo|hermes|qodercli|letta${
    escaped ? `|${escaped}` : ''
  })`;
  return (
    new RegExp(
      `^(?:\\([^)]+\\)\\s*)?PS\\s+[^>]*>\\s*(?:(?:&\\s*)?(?:['"]?[^'"]*[/\\\\])?${agentPat}['"]?(?:\\s+.*)?)?$`,
      'i'
    ).test(line) ||
    new RegExp(
      `^[❯›>$]\\s*(?:&\\s*)?${agentPat}(?:\\s+(?:--?\\S+|resume|continue))*\\s*$`,
      'i'
    ).test(line)
  );
}

const CLAUDE_TURN_CHROME_RE =
  /^(?:[✻*⏺]\s+\S.*\bfor\s+\d+\s*[hms]|Thought\s+for\s+\d+\s*[hms])/i;

const PROSE_OR_MARKDOWN_LINE_RE = /^(?:[-*•⏺]\s+|#{1,6}\s+)|[。；：，！？]/;

function isInteractiveHintLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 160 || PROSE_OR_MARKDOWN_LINE_RE.test(trimmed)) return false;
  return INTERACTIVE_HINT_RE.test(trimmed);
}

function isEffortSliderLine(line: string): boolean {
  const trimmed = line.trim();
  if (!EFFORT_SLIDER_RE.test(trimmed)) return false;
  // Multi-keybinding footer lines (e.g. "enter resume   esc exit   ←/→ change option")
  // are navigation hints, not model reasoning-effort sliders.
  if (
    /\benter\s+(?:to\s+)?(?:select|confirm|resume|fork|open)\b/i.test(trimmed) &&
    /\besc\s+(?:to\s+)?(?:back|cancel|exit|close)\b/i.test(trimmed) &&
    !/\beffort\b/i.test(trimmed)
  ) {
    return false;
  }
  return true;
}

function isInteractiveMenuSignalLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 160 || PROSE_OR_MARKDOWN_LINE_RE.test(trimmed)) return false;
  return INTERACTIVE_MENU_SIGNAL_RE.test(trimmed);
}

function hasTrailingIdlePrompt(rawLines: string[], brand: string): boolean {
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const trimmed = rawLines[i].trim();
    if (
      !trimmed ||
      PURE_BORDER_RE.test(trimmed) ||
      TERMINAL_STATUS_FOOTER_RE.test(trimmed) ||
      isShellBootstrap(trimmed, brand)
    ) {
      continue;
    }
    return BARE_PROMPT_RE.test(trimmed) || TUI_PLACEHOLDER_PROMPT_RE.test(trimmed);
  }
  return false;
}

function stripTrailingStatusChrome(rawLines: string[], brand: string): string[] {
  let end = rawLines.length - 1;
  while (end >= 0) {
    const trimmed = rawLines[end].trim();
    if (
      !trimmed ||
      PURE_BORDER_RE.test(trimmed) ||
      BARE_PROMPT_RE.test(trimmed) ||
      TERMINAL_STATUS_FOOTER_RE.test(trimmed) ||
      TUI_PLACEHOLDER_PROMPT_RE.test(trimmed) ||
      isShellBootstrap(trimmed, brand)
    ) {
      end--;
      continue;
    }
    break;
  }
  return rawLines.slice(0, end + 1);
}

function cleanPanelContentLines(slice: string[], brand: string): string[] {
  const out: string[] = [];
  for (const rawLine of slice) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (PURE_BORDER_RE.test(trimmed) || COPILOT_TAB_BAR_RE.test(trimmed)) continue;
    if (isShellBootstrap(trimmed, brand)) continue;
    if (TERMINAL_STATUS_FOOTER_RE.test(trimmed)) continue;
    if (TUI_PLACEHOLDER_PROMPT_RE.test(trimmed)) continue;
    if (BARE_PROMPT_RE.test(trimmed)) continue;
    if (CLAUDE_TURN_CHROME_RE.test(trimmed)) continue;
    if (trimmed === '↑' || trimmed === '↓') {
      out.push(trimmed);
      continue;
    }
    const unwrapped = rawLine
      .replace(/^\s*[│┃║]\s?/, '')
      .replace(/\s?[│┃║]\s*$/, '')
      .trim();
    if (!unwrapped || PURE_BORDER_RE.test(unwrapped) || TERMINAL_STATUS_FOOTER_RE.test(unwrapped)) {
      continue;
    }
    out.push(unwrapped);
  }
  return out;
}

function splitOptionLabelAndDesc(body: string): { label: string; description?: string } {
  // Collapse TUI column-alignment spaces right after item numbers (e.g. "1.  Default" -> "1. Default")
  const normalized = body.trim().replace(/^(\d+\.)\s+/, '$1 ');
  const wideSplit = normalized.match(/^(.+?)\s{2,}(.+)$/);
  if (wideSplit) {
    return {
      label: wideSplit[1].trim(),
      description: wideSplit[2].replace(/\s{2,}/g, ' ').trim(),
    };
  }
  return { label: normalized };
}

// Codex uses › for ordinary prompts and ▸ for collapsed turn history. Only a
// live picker has a selection cursor and navigation keys at the bottom.
function hasCodexPicker(lines: string[]): boolean {
  const footer = lines.at(-1) ?? '';
  if (!/^(?:press\s+)?(?:enter\b|esc\b|↑\/?↓|←\/?→|tab\b|space\b|ctrl\+)/i.test(footer)) return false;
  if (!isInteractiveHintLine(footer) || /\besc to interrupt\b/i.test(footer)) return false;
  for (let i = lines.length - 2; i >= 0; i--) {
    if (/^[▸•]\s/.test(lines[i])) return false;
    if (/^[›❯]\s+\S/.test(lines[i])) return true;
  }
  return false;
}

function parseInteractiveMenuItems(lines: string[], allowMenu = true): {
  items: InteractivePanelItem[];
  optionCount: number;
  selectedOptionIndex: number;
  isInteractive: boolean;
  supportsSessionOnlyKey: boolean;
  supportsSpaceToggle: boolean;
} {
  if (lines.length === 0 || !allowMenu) {
    return {
      items: lines.map(text => ({ kind: 'text', text })),
      optionCount: 0,
      selectedOptionIndex: -1,
      isInteractive: false,
      supportsSessionOnlyKey: false,
      supportsSpaceToggle: false,
    };
  }

  const cursorLineIndices = new Set<number>();
  const numberedLineIndices = new Set<number>();
  const allNumberedOptionNumbers = new Map<number, number>();
  let hasHint = false;
  let hasHeader = false;
  let hasStandaloneScrollDown = false;
  let hasInlineScrollDown = false;
  let hasMoreModelsLine = false;
  let supportsSessionOnlyKey = false;
  let supportsSpaceToggle = false;

  let hasPickerCursorEvidence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/\bs\s+to\s+use\s+this\s+session\s+only\b/i.test(line)) {
      supportsSessionOnlyKey = true;
    }
    if (/\bspace\s+to\s+toggle\b/i.test(line)) {
      supportsSpaceToggle = true;
    }
    if (line === '↓') {
      hasStandaloneScrollDown = true;
      continue;
    }
    if (MORE_ITEMS_SCROLL_RE.test(line)) {
      hasMoreModelsLine = true;
      continue;
    }
    if (PROGRESS_DIVIDER_RE.test(line)) {
      continue;
    }
    if (isEffortSliderLine(line)) {
      hasHint = true;
      continue;
    }
    const isHintLine = isInteractiveHintLine(line);
    const isHeaderLine = i <= 2 && INTERACTIVE_HEADER_RE.test(line);
    if (isHintLine) hasHint = true;
    if (isHeaderLine) hasHeader = true;
    if (isHintLine || isHeaderLine) {
      continue;
    }
    if (ASK_USER_TAB_STRIP_RE.test(line)) continue;
    if (COMMAND_ECHO_PREFIX_RE.test(line)) continue;
    if (TUI_PLACEHOLDER_PROMPT_RE.test(line)) continue;
    const cursorMatch = line.match(MENU_CURSOR_LINE_RE);
    if (cursorMatch) {
      cursorLineIndices.add(i);
      if (PICKER_CURSOR_EVIDENCE_RE.test(line)) {
        hasPickerCursorEvidence = true;
      }
      const cursorNumMatch = cursorMatch[1].match(/^(\d+)\.\s+\S/);
      if (cursorNumMatch) {
        allNumberedOptionNumbers.set(i, Number.parseInt(cursorNumMatch[1], 10));
      }
    } else if (NUMBERED_OPTION_RE.test(line)) {
      numberedLineIndices.add(i);
      const scrollMatch = line.match(INLINE_SCROLL_NUMBERED_RE);
      if (scrollMatch?.[1] === '↓') {
        hasInlineScrollDown = true;
      }
      const numMatch = line.match(/^(?:[↑↓]\s+)?(\d+)\.\s+/);
      if (numMatch) {
        allNumberedOptionNumbers.set(i, Number.parseInt(numMatch[1], 10));
      }
    }
  }

  // Require positive interactive menu evidence (header, navigation hint, numbered list, or picker cursor metadata)
  // so a normal idle prompt like "› Ask Codex to do anything" is NEVER mistaken for an interactive menu!
  const hasMenuStructure =
    hasHeader || hasHint || numberedLineIndices.size >= 2 || hasPickerCursorEvidence;

  const isMetaOrChrome = (line: string): boolean =>
    line === '↑' ||
    line === '↓' ||
    MORE_ITEMS_SCROLL_RE.test(line) ||
    PROGRESS_DIVIDER_RE.test(line) ||
    isEffortSliderLine(line) ||
    INTERACTIVE_HEADER_RE.test(line) ||
    isInteractiveHintLine(line) ||
    ASK_USER_TAB_STRIP_RE.test(line) ||
    COMMAND_ECHO_PREFIX_RE.test(line) ||
    TUI_PLACEHOLDER_PROMPT_RE.test(line) ||
    TERMINAL_STATUS_FOOTER_RE.test(line) ||
    /^(?:[-*]\s+|#{1,6}\s+)/.test(line) ||
    /^(?:Model Name|Provider|Context|Cost|Pricing|Switch between|Applies to|Use arrow|Press|Tip:|Note:|Search:|Filter:|Type to (?:filter|search)|Updated\s+Branch|Updated\s+CWD|Current model:|Showing \d+|Effort:|Thinking effort)/i.test(
      line
    ) ||
    /(?:[:：?？。])\s*$/.test(line) ||
    /^[•●⏺✻⎿└├⚠←]/.test(line);

  // In Claude Code terminals, user prompts ("❯ ...") and assistant replies ("● ...") share the
  // same leading glyphs as menu cursors. Never treat unnumbered cursor-like lines ABOVE the first
  // numbered option ("1. ...") as menu options, and only ever allow ONE active cursor per menu!
  if (allNumberedOptionNumbers.size > 0) {
    const firstNumIdx = Math.min(...allNumberedOptionNumbers.keys());
    for (const idx of Array.from(cursorLineIndices)) {
      if (idx < firstNumIdx) {
        cursorLineIndices.delete(idx);
      }
    }
  }
  if (cursorLineIndices.size > 1) {
    const activeCursorIdx = Math.max(...cursorLineIndices);
    cursorLineIndices.clear();
    cursorLineIndices.add(activeCursorIdx);
  }

  const optionLineIndices = new Set<number>(
    hasMenuStructure ? [...cursorLineIndices, ...numberedLineIndices] : []
  );
  const wrappedDescLineIndices = new Set<number>();

  if (hasMenuStructure && allNumberedOptionNumbers.size > 0) {
    const sortedNum = Array.from(allNumberedOptionNumbers.keys()).sort((a, b) => a - b);
    const firstNum = sortedNum[0];
    const lastNum = sortedNum[sortedNum.length - 1];
    const lastOptionNumber = allNumberedOptionNumbers.get(lastNum) ?? 0;

    for (let i = firstNum + 1; i < lastNum; i++) {
      if (optionLineIndices.has(i)) continue;
      if (!isMetaOrChrome(lines[i].trim())) {
        wrappedDescLineIndices.add(i);
      }
    }

    for (let i = lastNum + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (isMetaOrChrome(trimmed)) {
        break;
      }
      if (optionLineIndices.has(i)) continue;
      const hasHintAfter = lines
        .slice(i + 1)
        .some((l) => isInteractiveHintLine(l) || EFFORT_SLIDER_RE.test(l.trim()));
      if (
        lastOptionNumber < 9 &&
        hasHint &&
        hasHintAfter &&
        !LOOKS_LIKE_UNNUMBERED_OPTION_RE.test(trimmed)
      ) {
        wrappedDescLineIndices.add(i);
      } else {
        optionLineIndices.add(i);
      }
    }
  } else if (hasMenuStructure && cursorLineIndices.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < lines.length; i++) {
        if (optionLineIndices.has(i)) continue;
        if (isMetaOrChrome(lines[i].trim())) continue;
        if (optionLineIndices.has(i - 1) || optionLineIndices.has(i + 1)) {
          optionLineIndices.add(i);
          changed = true;
        }
      }
    }
  } else if (hasHeader && hasHint && allNumberedOptionNumbers.size === 0 && cursorLineIndices.size === 0) {
    // Some CLIs (e.g. Copilot CLI's "Copilot needs information." dialog on initial render)
    // highlight the default row via ANSI color or a leading "✓ " without a "❯" glyph until
    // the user presses Down. Recover the contiguous option block strictly between header and hint.
    const hintIdx = lines.findIndex((l) => isInteractiveHintLine(l));
    const searchEnd = hintIdx > 0 ? hintIdx : lines.length;
    const candidateBlock: number[] = [];
    for (let i = searchEnd - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (isMetaOrChrome(trimmed)) {
        if (candidateBlock.length > 0) break;
        continue;
      }
      candidateBlock.unshift(i);
    }
    if (candidateBlock.length >= 2) {
      const checkedIdx = candidateBlock.find((idx) => /^[✓✔]\s+/.test(lines[idx].trim()));
      cursorLineIndices.add(checkedIdx ?? candidateBlock[0]);
      for (const idx of candidateBlock) {
        optionLineIndices.add(idx);
      }
    }
  }

  const items: InteractivePanelItem[] = [];
  let optionCount = 0;
  let selectedOptionIndex = -1;
  let emittedTopScrollUp = false;
  let firstOptionEmitted = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (wrappedDescLineIndices.has(i)) {
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'option') {
        const extra = line.replace(/\s{2,}/g, ' ');
        prev.description = prev.description ? `${prev.description} ${extra}` : extra;
        continue;
      }
    }
    if (line === '↑') {
      let hiddenAbove: number | undefined;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        const m = lines[j].trim().match(/^(?:(?:❯|›|→|▸|►|●|↑)\s+)?(\d+)\.\s+/);
        if (m) {
          const n = Number.parseInt(m[1], 10);
          if (n > 1) hiddenAbove = n - 1;
          break;
        }
      }
      emittedTopScrollUp = true;
      items.push({
        kind: 'scroll',
        direction: 'up',
        label: hiddenAbove
          ? `Scroll up (${hiddenAbove} more above)`
          : 'More options above',
        extraCount: hiddenAbove,
      });
      continue;
    }
    if (line === '↓') {
      items.push({ kind: 'scroll', direction: 'down', label: 'More options below', extraCount: 1 });
      continue;
    }
    const moreMatch = line.match(MORE_ITEMS_SCROLL_RE);
    if (moreMatch) {
      const count = Number.parseInt(moreMatch[1], 10) || 1;
      const noun = moreMatch[2] || 'more';
      items.push({
        kind: 'scroll',
        direction: 'down',
        label: `Show +${count} more ${noun}`,
        extraCount: count,
      });
      continue;
    }
    if (ASK_USER_TAB_STRIP_RE.test(line)) {
      const hasArrows = /[←→]/.test(line);
      const cleanedStrip = line.replace(/^[←]\s*/, '').replace(/\s*[→]$/, '').trim();
      const tabs = cleanedStrip
        .split(/\s{2,}/)
        .map((s) => s.trim())
        .filter(Boolean);
      items.push({ kind: 'tabs', tabs: tabs.length > 0 ? tabs : [cleanedStrip], hasArrows });
      continue;
    }
    if (
      !firstOptionEmitted &&
      (INTERACTIVE_HEADER_RE.test(line) ||
        (/[?？]$/.test(line) && line.length <= 180 && !COMMAND_ECHO_PREFIX_RE.test(line)))
    ) {
      // Merge wrapped 2-3 line questions (e.g. "How does this dialog look on your phone" +
      // "— and do you want to publish v0.4.2 now?") into ONE bold header instead of monospace boxes.
      const parts = [line.replace(/\s{2,}/g, ' · ')];
      if (/[?？]$/.test(line) && !PERMISSION_CONFIRM_HEADER_RE.test(line)) {
        let merged = 0;
        while (merged < 3 && items.length > 0) {
          const prevItem = items[items.length - 1];
          if (prevItem.kind !== 'text' || /^[❯●⏺✻*\-•│┃║]/.test(prevItem.text)) break;
          items.pop();
          const prevText = prevItem.text.trim();
          if (prevText) {
            parts.unshift(prevText);
            merged++;
          }
        }
      }
      items.push({ kind: 'header', text: parts.join(' ') });
      continue;
    }
    const progressMatch = line.match(PROGRESS_DIVIDER_RE);
    if (progressMatch) {
      items.push({ kind: 'hint', text: progressMatch[1].trim() });
      continue;
    }
    if (isEffortSliderLine(line)) {
      items.push({ kind: 'effort', text: line.replace(/\s{2,}/g, ' ') });
      continue;
    }
    if (isInteractiveHintLine(line) || /^Model Name:\s*/i.test(line)) {
      items.push({ kind: 'hint', text: line.replace(/\s{2,}/g, ' · ') });
      continue;
    }
    if (optionLineIndices.has(i)) {
      const isSelected = cursorLineIndices.has(i);
      const inlineScroll = !isSelected ? line.match(INLINE_SCROLL_NUMBERED_RE) : null;
      const body = isSelected
        ? line.replace(/^(?:❯|›|→|▸|►|●)\s+/, '')
        : inlineScroll
          ? inlineScroll[2]
          : line;

      const numMatch = body.match(/^(\d+)\.\s+/);
      const itemNum = numMatch ? Number.parseInt(numMatch[1], 10) : null;
      if (!firstOptionEmitted && !emittedTopScrollUp) {
        if (itemNum !== null && itemNum > 1) {
          const hiddenAbove = itemNum - 1;
          emittedTopScrollUp = true;
          items.push({
            kind: 'scroll',
            direction: 'up',
            label: `Scroll up (${hiddenAbove} more above)`,
            extraCount: hiddenAbove,
          });
        } else if (inlineScroll?.[1] === '↑') {
          emittedTopScrollUp = true;
          items.push({
            kind: 'scroll',
            direction: 'up',
            label: 'Scroll up for earlier options',
            extraCount: 1,
          });
        }
      }
      firstOptionEmitted = true;

      const isCheckbox = /(?:\[[ xX✓✔]\]|[☐☑])/.test(body);
      if (isCheckbox) {
        supportsSpaceToggle = true;
      }
      const isCurrent = !isCheckbox && /(?:✓|✔|\(current\)|\(active\))/i.test(body);
      const { label: rawLabel, description } = splitOptionLabelAndDesc(body);
      // Strip redundant raw checkmark when we already show the dedicated [current] badge
      const label = isCurrent
        ? rawLabel
            .replace(/^[✓✔]\s+/g, '')
            .replace(/\s*[✓✔]\s*$/g, '')
            .replace(/\s+[✓✔]\s+/g, ' ')
            .trim()
        : rawLabel;
      const optIdx = optionCount++;
      if (isSelected) {
        selectedOptionIndex = optIdx;
      }
      items.push({
        kind: 'option',
        optionIndex: optIdx,
        label,
        description,
        isSelected,
        isCurrent,
        isCheckbox,
        raw: line,
      });
      if (inlineScroll?.[1] === '↓' && !hasMoreModelsLine && !hasStandaloneScrollDown && hasInlineScrollDown) {
        items.push({
          kind: 'scroll',
          direction: 'down',
          label: 'Scroll down for more options',
          extraCount: 1,
        });
      }
      continue;
    }
    if (
      items.length > 0 &&
      items[items.length - 1].kind === 'header' &&
      !COMMAND_ECHO_PREFIX_RE.test(line) &&
      !/^[⎿└]/.test(line)
    ) {
      items.push({ kind: 'subtitle', text: line.replace(/\s{2,}/g, ' ') });
      continue;
    }
    items.push({ kind: 'text', text: line.replace(/\s{3,}/g, '  ') });
  }

  const isInteractive =
    optionCount > 0 || (hasHint && (hasHeader || cursorLineIndices.size > 0 || lines.length >= 2));
  return {
    items,
    optionCount,
    selectedOptionIndex,
    isInteractive,
    supportsSessionOnlyKey,
    supportsSpaceToggle,
  };
}

function sliceActivePanelFromRaw(
  rawText: string,
  brand: string,
  activeSlashCommand?: ActiveSlashCommand | null
): string[] {
  const sanitized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const rawLines = sanitized.split('\n');
  // In auto-detect mode (no explicit active slash command), an agent sitting at its
  // idle composer prompt (e.g. bare "❯" / "› Ask Codex to do anything") does NOT have
  // an open interactive modal — never mistake completed chat prose above the prompt!
  if (!activeSlashCommand && hasTrailingIdlePrompt(rawLines, brand)) {
    return [];
  }
  const trimmedLines = stripTrailingStatusChrome(rawLines, brand);
  if (trimmedLines.length === 0) return [];

  // Drop empty screen-padding lines before taking the trailing window so full-screen TUIs
  // (like Codex `/resume` with 30+ blank padding rows between the session list and footer)
  // never lose their top header/options or blind the footer-divider lookback!
  const nonEmptyLines = trimmedLines.filter((l) => l.trim().length > 0);
  const windowStart = Math.max(0, nonEmptyLines.length - 65);
  const windowLines = nonEmptyLines.slice(windowStart);

  const hasSignalInWindow = windowLines.some((l) =>
    isInteractiveMenuSignalLine(
      l.replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '').trim()
    )
  );

  // Locate the outer horizontal divider bounding the active bottom dialog FIRST so Rule 1
  // never accidentally reaches above it into an older approved Bash command or /model in scrollback!
  let outerDividerIdx = -1;
  let outerDividerBelow: string[] = [];
  if (hasSignalInWindow || activeSlashCommand) {
    for (let i = windowLines.length - 1; i >= 0; i--) {
      if (!HORIZONTAL_DIVIDER_RE.test(windowLines[i])) continue;
      const below = cleanPanelContentLines(windowLines.slice(i + 1), brand);
      if (
        below.length > 0 &&
        (hasSignalInWindow
          ? below.some((l) => isInteractiveMenuSignalLine(l))
          : Boolean(activeSlashCommand))
      ) {
        // Skip internal/footer dividers inside a multi-section dialog or full-screen picker
        // (e.g. Claude's AskUserQuestion divider between "3. Type something." and "4. Chat about this",
        // or Codex `/resume`'s bottom progress divider "──── 4 / 13 · 100% ─" above keybinding hints)
        // so we don't chop off the header and selectable options above the divider!
        if (hasSignalInWindow || activeSlashCommand) {
          const firstBelowNum = below[0]?.match(/^(?:(?:❯|›|→|▸|►|●|↑|↓)\s+)?(\d+)\.\s+/);
          const belowStartsMidList =
            firstBelowNum !== null && Number.parseInt(firstBelowNum[1], 10) > 1;
          const belowHasCursor = below.some((l) => MENU_CURSOR_LINE_RE.test(l));
          const recentAbove = windowLines.slice(Math.max(0, i - 40), i);
          const aboveHasOptionOrCursor = recentAbove.some((l) => {
            const unwrapped = l.replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '').trim();
            return (
              MENU_CURSOR_LINE_RE.test(unwrapped) ||
              NUMBERED_OPTION_RE.test(unwrapped) ||
              INTERACTIVE_HEADER_RE.test(unwrapped)
            );
          });
          if ((belowStartsMidList || !belowHasCursor) && aboveHasOptionOrCursor) {
            continue;
          }
        }
        outerDividerIdx = i;
        outerDividerBelow = below;
        break;
      }
    }
  }

  // Rule 1: Explicit interactive dialog header / AskUserQuestion tab strip — constrained
  // strictly to lines AT OR BELOW outerDividerIdx so stale scrollback headers never leak!
  const headerSearchFloor = outerDividerIdx >= 0 ? outerDividerIdx + 1 : 0;
  for (let i = windowLines.length - 1; i >= headerSearchFloor; i--) {
    const t = windowLines[i].replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '').trim();
    if (ASK_USER_TAB_STRIP_RE.test(t) || INTERACTIVE_HEADER_RE.test(t)) {
      let startIdx = i;
      // Permission confirmation lines like "Do you want to proceed?" sit below the tool
      // title + command preview inside the same divider-bounded box — include that context!
      if (PERMISSION_CONFIRM_HEADER_RE.test(t)) {
        const stopFloor = outerDividerIdx >= 0 ? outerDividerIdx + 1 : Math.max(0, i - 28);
        for (let k = i - 1; k >= stopFloor; k--) {
          const prevLine = windowLines[k].replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '').trim();
          if (HORIZONTAL_DIVIDER_RE.test(windowLines[k])) {
            startIdx = k + 1;
            break;
          }
          if (ASK_USER_TAB_STRIP_RE.test(prevLine)) {
            startIdx = k;
            break;
          }
          if (CLAUDE_TURN_CHROME_RE.test(prevLine) || /^[❯●]\s+/.test(prevLine)) {
            startIdx = k + 1;
            break;
          }
          startIdx = k;
        }
      }
      const cleaned = cleanPanelContentLines(windowLines.slice(startIdx), brand);
      if (cleaned.length > 0) return cleaned;
    }
  }

  // Rule 2: Outer horizontal divider separating the bottom interactive dialog from scrollback
  if (outerDividerBelow.length > 0) {
    return outerDividerBelow;
  }

  // Rule 3: Explicit echoed slash command (e.g. "❯ /model" + "⎿ Kept model as ...")
  if (activeSlashCommand) {
    const escapedCmd = activeSlashCommand.command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const echoRe = new RegExp(`^(?:❯|›|>|\\$)\\s*${escapedCmd}(?:\\s|$)`, 'i');
    for (let i = windowLines.length - 1; i >= 0; i--) {
      if (echoRe.test(windowLines[i].trim())) {
        const cleaned = cleanPanelContentLines(windowLines.slice(i), brand);
        if (cleaned.length > 0) return cleaned;
      }
    }

    // Rule 4: Scroll-aware anchor diff against baselineClean
    const currentClean = cleanPanelContentLines(trimmedLines, brand);
    const baseClean = cleanPanelContentLines(
      stripTrailingStatusChrome(
        activeSlashCommand.baselineClean
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          .replace(STRAY_ANSI_RE, '')
          .split('\n'),
        brand
      ),
      brand
    );
    if (baseClean.length > 0 && currentClean.length > 0) {
      for (let bIdx = baseClean.length - 1; bIdx >= Math.max(0, baseClean.length - 6); bIdx--) {
        const anchor = baseClean[bIdx];
        const matchIdx = currentClean.lastIndexOf(anchor);
        if (matchIdx !== -1 && matchIdx < currentClean.length - 1) {
          return currentClean.slice(matchIdx + 1).slice(-28);
        }
      }
    }
    return currentClean.slice(-18);
  }

  // Auto-detect fallback when no header or divider existed
  const cleanedWindow = cleanPanelContentLines(windowLines, brand);
  const firstSignal = cleanedWindow.findIndex((l) => isInteractiveMenuSignalLine(l));
  if (firstSignal === -1) return [];
  return cleanedWindow.slice(Math.max(0, firstSignal - 2)).slice(-24);
}

export function extractInteractiveCommandPanel(
  clean: string,
  brand: string,
  activeSlashCommand?: ActiveSlashCommand | null
): InteractivePanelData | null {
  const followUp = brand === 'codex' ? codexFollowUp(clean) : null;
  if (followUp && followUp.kind !== 'choices') return null;
  if (followUp) activeSlashCommand = null;
  if (!activeSlashCommand && brand === 'codex' && /^\s*›\s+Ask a follow-up question\s*$/im.test(clean)) {
    return null;
  }
  if (activeSlashCommand) {
    const unchanged = clean.trim() === activeSlashCommand.baselineClean.trim();
    if (unchanged) {
      return {
        title: activeSlashCommand.command,
        lines: [],
        items: [],
        optionCount: 0,
        selectedOptionIndex: -1,
        isInteractive: true,
        supportsSessionOnlyKey: false,
        supportsSpaceToggle: false,
        waiting: true,
        isAutoDetected: false,
        signature: `wait:${activeSlashCommand.command}:${activeSlashCommand.sentAt}`,
      };
    }

    const lines = sliceActivePanelFromRaw(clean, brand, activeSlashCommand);
    if (lines.length === 0) return null;
    const {
      items,
      optionCount,
      selectedOptionIndex,
      isInteractive,
      supportsSessionOnlyKey,
      supportsSpaceToggle,
    } = parseInteractiveMenuItems(lines, brand !== 'codex' || hasCodexPicker(lines));
    return {
      title: activeSlashCommand.command,
      lines,
      items,
      optionCount,
      selectedOptionIndex,
      isInteractive,
      supportsSessionOnlyKey,
      supportsSpaceToggle,
      waiting: false,
      isAutoDetected: false,
      signature: lines.join('\n'),
    };
  }

  const lines = followUp?.lines ?? sliceActivePanelFromRaw(clean, brand, null);
  if (lines.length === 0 || (brand === 'codex' && !followUp && !hasCodexPicker(lines))) return null;
  const {
    items,
    optionCount,
    selectedOptionIndex,
    isInteractive,
    supportsSessionOnlyKey,
    supportsSpaceToggle,
  } = parseInteractiveMenuItems(lines);
  if (!isInteractive) return null;
  // In auto-detect mode, real interactive pickers always highlight an active row with a cursor
  // (❯/›/→/▸/►/●). Only allow cursorless auto-detect for compact standalone dialogs (like
  // OpenCode's boxed "Help   esc/enter") that start with an explicit dialog header.
  if (optionCount > 0 && selectedOptionIndex < 0) return null;
  if (
    optionCount === 0 &&
    (lines.length > 16 || !INTERACTIVE_HEADER_RE.test(lines[0]?.trim() || ''))
  ) {
    return null;
  }

  const inferredTitle = lines.some((l) =>
    /^(?:Bash command|Edit file|Write file|Read file|Create file|Delete file|Run command|MCP tool|Do you want to|Allow\s+|Confirm\b)/i.test(
      l
    )
  )
    ? 'Approval'
    : lines.some((l) => ASK_USER_TAB_STRIP_RE.test(l)) ||
        lines.some((l) =>
          /^[A-Za-z][A-Za-z0-9 _-]{0,24}\s+needs\s+(?:information|input|your\s+input|confirmation)\b/i.test(
            l
          )
        ) ||
        (optionCount > 0 && items.some((it) => it.kind === 'header' && it.text.endsWith('?')))
      ? 'Choose an option'
      : lines.some((l) => /^(?:Resume|Fork)\s+(?:a\s+previous\s+)?session\b|\benter\s+(?:to\s+)?resume\b/i.test(l))
        ? '/resume'
      : lines.some((l) => /\bmodel\b/i.test(l))
        ? '/model'
        : lines.some((l) => /\bhelp\b/i.test(l))
          ? '/help'
          : 'Interactive Menu';

  return {
    title: inferredTitle,
    lines,
    items,
    optionCount,
    selectedOptionIndex,
    isInteractive,
    supportsSessionOnlyKey,
    supportsSpaceToggle,
    waiting: false,
    isAutoDetected: true,
    signature: lines.join('\n'),
  };
}

type OptionItem = Extract<InteractivePanelItem, { kind: 'option' }>;

/** Taps on options that just appeared or changed are ignored this long (they may have slid under the finger). */
export const OPTION_TAP_GUARD_MS = 450;
/** How long a risky option stays armed after the first tap. */
const RISKY_CONFIRM_MS = 3500;
/** A confirming tap this soon after arming is the second half of a double tap, not a decision. */
const RISKY_CONFIRM_MIN_MS = 400;

function optionItems(panel: InteractivePanelData): OptionItem[] {
  return panel.items.filter((it): it is OptionItem => it.kind === 'option');
}

/**
 * What a menu shows the person: its title, the question, what it is about (the command or edit
 * being approved) and every option's words. Not the cursor position, which is read again whenever
 * keys are worked out, nor hints. In body text only status lines have their ticking parts masked
 * (menuDigestLine), so a changed command is always a different menu.
 */
export function interactivePanelDigest(panel: InteractivePanelData): string {
  const parts: string[] = [panel.title];
  for (const it of panel.items) {
    if (it.kind === 'header' || it.kind === 'subtitle') parts.push(`${it.kind}:${it.text}`);
    else if (it.kind === 'option') parts.push(`option:${it.label}`);
    else if (it.kind === 'text') {
      const body = menuDigestLine(it.text);
      if (body) parts.push(`text:${body}`);
    }
  }
  return parts.join('\u0001');
}

type KeysPlan = { keys: string[]; submits: boolean } | { notice: string } | null;

/**
 * Keys that act on `label` in `panel` as it is now: move the cursor there, or (when it is already
 * there) choose it. Null when the menu no longer has that option; a notice when no cursor is
 * visible, since a bare Enter would choose whatever the agent's cursor is on.
 */
function keysForOption(panel: InteractivePanelData, label: string, hintIndex: number): KeysPlan {
  const matches = optionItems(panel).filter((o) => o.label === label);
  if (matches.length === 0) return null;
  const target = matches.reduce((best, o) =>
    Math.abs(o.optionIndex - hintIndex) < Math.abs(best.optionIndex - hintIndex) ? o : best
  );
  const choose = [target.isCheckbox && panel.supportsSpaceToggle ? 'Space' : 'Enter'];
  if (target.isSelected) return { keys: choose, submits: true };
  if (panel.selectedOptionIndex < 0) return { notice: NO_CURSOR_NOTICE };
  const delta = target.optionIndex - panel.selectedOptionIndex;
  const key = delta > 0 ? 'Down' : 'Up';
  return { keys: Array.from({ length: Math.min(50, Math.abs(delta)) }, () => key), submits: false };
}

const MENU_CHANGED_NOTICE = 'The menu changed on the computer, so nothing was sent. Check it and tap again.';
const UNREACHABLE_NOTICE = "Couldn't check the menu on the computer, so nothing was sent. Try again.";
const NO_CURSOR_NOTICE = "Can't tell which option is highlighted on the computer, so nothing was sent. Choose it in the original terminal.";

export function InteractiveCommandCard({
  panel,
  onSendKeys,
  onDismiss,
  onSwitchToTerm,
  revalidate,
}: {
  panel: InteractivePanelData;
  onSendKeys?: (keys: string[]) => Promise<void> | void;
  onDismiss: () => void;
  onSwitchToTerm?: () => void;
  /** Reads the pane again and returns the menu it shows now (null when it shows none). */
  revalidate?: () => Promise<InteractivePanelData | null>;
}) {
  const desktopControls = useDesktopControls();
  const [sending, setSending] = useState(false);
  const [armed, setArmed] = useState<{ label: string; at: number } | null>(null);
  const armedLabel = armed?.label ?? null;
  const [notice, setNotice] = useState<string | null>(null);
  const digest = useMemo(() => interactivePanelDigest(panel), [panel]);
  const shownAtRef = useRef(Date.now());
  const digestRef = useRef(digest);
  if (digestRef.current !== digest) {
    digestRef.current = digest;
    shownAtRef.current = Date.now();
  }

  useEffect(() => {
    setArmed(null);
    setNotice(null);
  }, [digest]);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(null), RISKY_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [armed]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const sendKeySequence = async (keys: string[], dismissAfter = false) => {
    if (!onSendKeys || keys.length === 0 || sending) return;
    setSending(true);
    try {
      await onSendKeys(keys);
      if (dismissAfter) {
        onDismiss();
      }
    } catch {
      setNotice('Input not confirmed. Check the current selection before retrying.');
    } finally {
      window.setTimeout(() => setSending(false), 140);
    }
  };

  /**
   * Sends keys worked out from the menu the pane shows now, never from what this card painted:
   * the pane is read again first, and nothing is sent if its menu reads differently.
   */
  const sendForCurrentMenu = async (
    plan: (current: InteractivePanelData) => string[] | { notice: string } | null
  ): Promise<void> => {
    if (!onSendKeys || sending) return;
    setSending(true);
    try {
      let current: InteractivePanelData | null = panel;
      if (revalidate) {
        try {
          current = await revalidate();
        } catch {
          setNotice(UNREACHABLE_NOTICE);
          return;
        }
        if (!current || interactivePanelDigest(current) !== digest) {
          setNotice(MENU_CHANGED_NOTICE);
          return;
        }
      }
      const keys = plan(current);
      if (!keys) {
        setNotice(MENU_CHANGED_NOTICE);
        return;
      }
      if (!Array.isArray(keys)) {
        setNotice(keys.notice);
        return;
      }
      setNotice(null);
      if (keys.length > 0) await onSendKeys(keys);
    } catch {
      setNotice('Input not confirmed. Check the current selection before retrying.');
    } finally {
      window.setTimeout(() => setSending(false), 140);
    }
  };

  const tapIsTooSoon = () => Date.now() - shownAtRef.current < OPTION_TAP_GUARD_MS;

  /**
   * A risky choice: the first tap only arms it; a second tap within a few seconds (but not the
   * second half of a quick double tap) goes through.
   */
  const needsSecondTap = (label: string) => {
    if (!isRiskyOptionLabel(label)) return false;
    if (armed?.label === label) return Date.now() - armed.at < RISKY_CONFIRM_MIN_MS;
    setArmed({ label, at: Date.now() });
    return true;
  };

  const handleOptionTap = (item: OptionItem) => {
    if (!onSendKeys || sending || tapIsTooSoon()) return;
    const choosing = item.isSelected;
    if (choosing && needsSecondTap(item.label)) return;
    setArmed(null);
    void sendForCurrentMenu((current) => {
      const planned = keysForOption(current, item.label, item.optionIndex);
      if (!planned || 'notice' in planned) return planned;
      // A tap that only moves the cursor never chooses: if the cursor is already there
      // (moved on the computer meanwhile), there is nothing to send.
      if (planned.submits && !choosing) return [];
      return planned.keys;
    });
  };

  const selectedOption = optionItems(panel).find((o) => o.isSelected) ?? null;

  const handleSelectButton = () => {
    if (!onSendKeys || sending) return;
    if (!selectedOption) {
      // A menu without options (a prompt to press Enter) can take Enter; one with options but no
      // visible cursor cannot, since Enter would choose whatever the agent's cursor is on.
      void sendForCurrentMenu((current) =>
        optionItems(current).length === 0 ? ['Enter'] : { notice: NO_CURSOR_NOTICE }
      );
      return;
    }
    if (tapIsTooSoon() || needsSecondTap(selectedOption.label)) return;
    setArmed(null);
    void sendForCurrentMenu((current) => {
      const sel = optionItems(current).find((o) => o.isSelected);
      return sel && sel.label === selectedOption.label ? ['Enter'] : null;
    });
  };

  const handleScrollPage = (direction: 'up' | 'down', extraCount?: number) => {
    if (!onSendKeys || sending) return;
    const overshoot = extraCount !== undefined ? Math.max(1, Math.min(3, extraCount)) : 1;
    if (direction === 'down') {
      const toBottomEdge =
        panel.selectedOptionIndex >= 0 && panel.optionCount > 0
          ? Math.max(0, panel.optionCount - 1 - panel.selectedOptionIndex)
          : 0;
      const steps = Math.min(50, Math.max(1, toBottomEdge + overshoot));
      void sendKeySequence(Array.from({ length: steps }, () => 'Down'));
    } else {
      const toTopEdge = panel.selectedOptionIndex >= 0 ? panel.selectedOptionIndex : 0;
      const steps = Math.min(50, Math.max(1, toTopEdge + overshoot));
      void sendKeySequence(Array.from({ length: steps }, () => 'Up'));
    }
  };

  const handleCloseButton = () => {
    if (panel.isInteractive && !panel.waiting && onSendKeys) {
      void sendKeySequence(['Escape'], true);
      return;
    }
    onDismiss();
  };

  return (
    <div
      data-testid="interactive-command-panel"
      className="rounded-xl border border-line bg-white"
    >
      <div className="flex items-center justify-between gap-2 rounded-t-2xl border-b border-line bg-emerald-500/[0.07] px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-800" />
          <span className="truncate font-mono text-[12px] font-semibold text-emerald-800">
            {panel.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onSwitchToTerm && (
            <button
              type="button"
              onClick={onSwitchToTerm}
              className="rounded-lg border border-line bg-subtle px-2 py-1 text-[10.5px] font-medium text-body transition-colors hover:bg-zinc-100 hover:text-ink"
            >
              Terminal
            </button>
          )}
          <button
            type="button"
            onClick={handleCloseButton}
            aria-label="Dismiss command output"
            className="flex h-6 w-6 items-center justify-center rounded-lg text-muted transition-colors hover:bg-zinc-100 hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {panel.waiting ? (
        <div className="flex items-center gap-2 px-3.5 py-3 text-xs text-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-800" />
          <span>Waiting for {panel.title} output…</span>
        </div>
      ) : (
        <div data-testid="interactive-panel-list" className="min-w-0 space-y-1 overflow-x-clip px-3 py-2.5">
          {panel.items.map((item, i) => {
            if (item.kind === 'header') {
              return (
                <div
                  key={i}
                  className="px-1 pt-0.5 pb-0.5 text-[13.5px] font-semibold text-ink"
                >
                  {item.text}
                </div>
              );
            }
            if (item.kind === 'subtitle') {
              return (
                <p key={i} className="px-1 pb-1 text-[11.5px] leading-snug text-muted">
                  {item.text}
                </p>
              );
            }
            if (item.kind === 'scroll') {
              const isUp = item.direction === 'up';
              return (
                <button
                  key={i}
                  type="button"
                  data-testid={isUp ? 'interactive-scroll-up' : 'interactive-scroll-down'}
                  disabled={sending || !onSendKeys}
                  onClick={() => handleScrollPage(item.direction, item.extraCount)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] py-1.5 text-[11.5px] font-medium text-emerald-800 transition-colors hover:border-emerald-400/40 hover:bg-emerald-500/[0.13] active:scale-[0.99] disabled:opacity-50"
                >
                  {isUp ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />}
                  <span>
                    {item.label || (isUp ? 'More options above' : 'More options below')}
                  </span>
                </button>
              );
            }
            if (item.kind === 'effort') {
              return (
                <div
                  key={i}
                  className="mt-1 flex items-center justify-between gap-2 rounded-xl border border-line bg-subtle px-3 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-body">
                    {item.text.replace(/\s*←\s*[\/·]?\s*→.*$/i, '').trim()}
                  </span>
                  {onSendKeys && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => void sendKeySequence(['Left'])}
                        aria-label="Decrease effort"
                        className="flex h-7 w-8 items-center justify-center rounded-lg border border-line bg-white font-mono text-xs text-ink hover:border-zinc-300 hover:bg-subtle active:scale-95 disabled:opacity-50"
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => void sendKeySequence(['Right'])}
                        aria-label="Increase effort"
                        className="flex h-7 w-8 items-center justify-center rounded-lg border border-line bg-white font-mono text-xs text-ink hover:border-zinc-300 hover:bg-subtle active:scale-95 disabled:opacity-50"
                      >
                        →
                      </button>
                    </div>
                  )}
                </div>
              );
            }
            if (item.kind === 'tabs') {
              return (
                <div
                  key={i}
                  className="mb-1 flex items-center gap-1 rounded-xl border border-line bg-subtle px-2 py-1.5"
                >
                  {item.hasArrows && onSendKeys && (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => void sendKeySequence(['Left'])}
                      aria-label="Previous question tab"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-line bg-white font-mono text-[11px] text-body hover:border-zinc-300 hover:text-ink active:scale-95 disabled:opacity-50"
                    >
                      ←
                    </button>
                  )}
                  <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto px-0.5">
                    {item.tabs.map((tabLabel, idx) => (
                      <span
                        key={idx}
                        className="shrink-0 rounded-md border border-line bg-subtle px-2 py-0.5 text-[11px] font-medium text-body"
                      >
                        {tabLabel}
                      </span>
                    ))}
                  </div>
                  {item.hasArrows && onSendKeys && (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => void sendKeySequence(['Right'])}
                      aria-label="Next question tab"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-line bg-white font-mono text-[11px] text-body hover:border-zinc-300 hover:text-ink active:scale-95 disabled:opacity-50"
                    >
                      →
                    </button>
                  )}
                </div>
              );
            }
            if (item.kind === 'option') {
              const isArmed = armedLabel === item.label;
              return (
                <button
                  key={i}
                  type="button"
                  data-testid="interactive-menu-option"
                  data-selected={item.isSelected ? 'true' : 'false'}
                  data-armed={isArmed ? 'true' : undefined}
                  disabled={sending || !onSendKeys}
                  onClick={() => handleOptionTap(item)}
                  className={`flex w-full min-w-0 items-start gap-2.5 overflow-hidden rounded-xl border px-3 py-2 text-left transition-all active:scale-[0.99] disabled:opacity-60 ${
                    isArmed
                      ? 'border-amber-400/60 bg-amber-500/[0.14] text-amber-800 shadow-sm'
                      : item.isSelected
                        ? 'border-emerald-400/45 bg-emerald-500/[0.14] text-emerald-800 shadow-sm'
                        : 'border-line bg-subtle text-ink hover:border-zinc-300 hover:bg-zinc-100'
                  }`}
                >
                  <span
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                      item.isSelected
                        ? 'bg-accent text-white'
                        : 'border border-line text-muted'
                    }`}
                  >
                    {item.isSelected ? '›' : ''}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 flex-1 text-[13px] font-semibold leading-snug break-words [overflow-wrap:anywhere]">
                        {item.label}
                      </span>
                      {(item.isCurrent || item.isSelected) && (
                        <div className="flex shrink-0 items-center gap-1 pt-0.5">
                          {item.isCurrent && (
                            <span className="rounded-md border border-emerald-400/30 bg-emerald-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-800">
                              current
                            </span>
                          )}
                          {item.isSelected && (
                            <span className="rounded-md bg-emerald-400/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-800">
                              {item.isCheckbox && panel.supportsSpaceToggle ? 'Space' : desktopControls ? '⏎' : 'Tap to select'}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    {item.description && (
                      <p
                        className={`mt-0.5 text-[11.5px] leading-snug break-words [overflow-wrap:anywhere] ${
                          item.isSelected ? 'text-emerald-800' : 'text-muted'
                        }`}
                      >
                        {item.description}
                      </p>
                    )}
                    {isArmed && (
                      <p className="mt-1 text-[11px] font-semibold text-amber-800">
                        Tap again to confirm
                      </p>
                    )}
                  </div>
                </button>
              );
            }
            if (item.kind === 'hint') {
              return (
                <div
                  key={i}
                  className="px-1 pt-1 text-[11px] leading-snug text-muted break-words [overflow-wrap:anywhere]"
                >
                  {item.text}
                </div>
              );
            }
            return (
              <div
                key={i}
                className="rounded-lg bg-subtle px-2 py-1 font-mono text-[12px] leading-relaxed text-ink whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              >
                {item.text}
              </div>
            );
          })}
          {notice && (
            <p
              data-testid="interactive-menu-notice"
              role="status"
              className="px-1 pt-1 text-[11.5px] leading-snug font-medium text-amber-800"
            >
              {notice}
            </p>
          )}
        </div>
      )}

      {onSendKeys && panel.isInteractive && (desktopControls || !panel.optionCount || panel.supportsSpaceToggle || panel.supportsSessionOnlyKey) && (
        <div className="flex flex-wrap items-center gap-1 rounded-b-2xl border-t border-line bg-subtle/95 px-2 py-1.5 backdrop-blur-md">
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Up'])}
            aria-label="Move selection up"
            className="inline-flex h-8 min-w-[34px] shrink-0 items-center justify-center rounded-xl border border-line bg-white px-2 text-ink transition-all hover:border-zinc-300 hover:bg-subtle active:scale-95 disabled:opacity-50"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Down'])}
            aria-label="Move selection down"
            className="inline-flex h-8 min-w-[34px] shrink-0 items-center justify-center rounded-xl border border-line bg-white px-2 text-ink transition-all hover:border-zinc-300 hover:bg-subtle active:scale-95 disabled:opacity-50"
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
          {(desktopControls || !panel.optionCount || panel.supportsSpaceToggle) && (
            <button
              type="button"
              disabled={sending}
              onClick={handleSelectButton}
              className={`inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl px-2.5 text-xs font-semibold text-white transition-all active:scale-95 disabled:opacity-50 ${
                selectedOption && armedLabel === selectedOption.label
                  ? 'bg-amber-800 hover:bg-amber-900'
                  : 'bg-accent hover:bg-emerald-900'
              }`}
            >
              <CornerDownLeft className="h-3.5 w-3.5 stroke-[2.5]" />
              <span>{selectedOption && armedLabel === selectedOption.label ? 'Confirm' : 'Select'}</span>
            </button>
          )}
          {panel.supportsSpaceToggle && (
            <button
              type="button"
              disabled={sending}
              onClick={() => void sendKeySequence(['Space'])}
              title="Toggle checkbox (Space)"
              className="inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/12 px-2 font-mono text-[11.5px] font-medium text-emerald-800 transition-all hover:bg-emerald-500/20 active:scale-95 disabled:opacity-50"
            >
              Space
            </button>
          )}
          {panel.supportsSessionOnlyKey && (
            <button
              type="button"
              disabled={sending}
              onClick={() => void sendKeySequence(['s'])}
              title="Apply to this session only (s)"
              className="inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/12 px-2 text-[11.5px] font-medium text-emerald-800 transition-all hover:bg-emerald-500/20 active:scale-95 disabled:opacity-50"
            >
              This session
            </button>
          )}
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Tab'])}
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-line bg-white px-2 font-mono text-[11.5px] font-medium text-ink transition-all hover:border-zinc-300 hover:bg-subtle active:scale-95 disabled:opacity-50"
          >
            Tab
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Escape'], true)}
            className="ml-auto inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/12 px-2 font-mono text-[11.5px] font-medium text-rose-800 transition-all hover:bg-rose-500/20 active:scale-95 disabled:opacity-50"
          >
            Esc
          </button>
        </div>
      )}
    </div>
  );
}
