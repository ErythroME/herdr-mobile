import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Folder,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Terminal,
  TerminalSquare,
  XCircle,
} from 'lucide-react';
import type { ChatMessage, ChatToolCall, ChatTranscript, DetectedImage, PaneInfo } from '../types';
import {
  basenamePath,
  formatRelativeTime,
  getAgentMeta,
  getAgentTheme,
  inferAgentBrandFromText,
  type AgentBrand,
} from '../utils/format';
import { formatBytes } from '../utils/images';
import { formatModelEffort } from '../utils/agentSettings';
import { isQuestionAnsweredByPrompt } from '../utils/menuSafety';
import {
  InteractiveCommandCard,
  extractInteractiveCommandPanel,
  type ActiveSlashCommand,
} from './InteractiveCommandPanel';
import { useDesktopControls } from '../hooks/useDesktopControls';
import { MarkdownContent } from './MarkdownContent';

export type { ActiveSlashCommand };

interface CleanReaderViewProps {
  clean: string;
  chat?: ChatTranscript | null;
  pane: PaneInfo;
  expectedBrand?: AgentBrand;
  tabLabel?: string;
  fontSize: number;
  updatedAt?: number;
  detectedImages: DetectedImage[];
  activeSlashCommand?: ActiveSlashCommand | null;
  onDismissSlashCommand?: () => void;
  onSendKeys?: (keys: string[]) => Promise<void> | void;
  onOpenImage: (img: DetectedImage) => void;
  onAnswerCodex?: (title: string, labels: string[], index: number) => Promise<void>;
  onQuickPrompt?: (text: string) => Promise<void>;
  onSwitchToTerm?: () => void;
  onCopyResponse: (text: string) => void;
  /** Reads the pane's visible screen again (for checking a menu before answering it); throws when unreachable. */
  onReadPaneText?: () => Promise<string | null>;
  /** `chat` is a saved copy from an earlier visit, shown until the live transcript arrives. */
  chatIsCached?: boolean;
}

type Block =
  | { type: 'prompt'; text: string }
  | { type: 'diff'; lines: string[] }
  | { type: 'code'; lang?: string; content: string }
  | { type: 'tool'; marker: string; text: string; tone: 'success' | 'error' | 'accent' | 'neutral' }
  | { type: 'error'; text: string }
  | { type: 'text'; lines: string[] };

// eslint-disable-next-line no-control-regex
const STRAY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PURE_BORDER_RE =
  /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃║╹╻╸╺╵╷|▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟▔▁\-_=~·•*]+$/;
const BLOCK_ART_CHAR_RE = /[▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟]/;
const COPILOT_TAB_BAR_RE =
  /^Current\s{2,}Sessions(?:\s{2,}Issues|\s{2,}Pull requests|\s{2,}Gists|\b)/i;
const LONG_RULE_RE = /[─━═]{6,}/g;
const PROMPT_RE = /^(?:[❯›>]|PS\s+[^>]+>|\$)\s+(.+)$/;
const SHELL_PROMPT_RE = /^(?:(?:\([^)]+\)\s*)?PS\s+[^>]+>|[❯›$])\s+(.+)$/;
const TUI_PLACEHOLDER_PROMPT_RE =
  /^[❯›>$]?\s*(?:Type your message|Ask anything[….]+|Ask a question|Send a message|Enter (?:a |your )?(?:message|prompt)|Try\s+"|@path\/to\/file)/i;
const BARE_PROMPT_RE = /^[❯›>$]\s*$/;
const TIPS_HEADER_RE = /^Tips for getting started:?$/i;
const PI_RESOURCE_SECTION_HEADER_RE = /^\[(?:Context|Skills|Skill conflicts|Extensions|Prompts|Themes)\]$/i;
const AI_TUI_CHROME_RE =
  /\bGemini CLI\s+v?\d|OpenAI Codex\s*\(v|\bCopilot\s+v\d|\bClaude Code\s+v\d|^pi\s+v?\d+\.\d+|\bAuthenticated with\s+|\bupdate available\b|\bupdate successful\b|^new version\s+\S+\s+is available\b|^changelog:\s*https?:\/\/|new version will be used|Attempting to automatically update|Installed with npm|See full release notes|Create GEMINI\.md|\/help for more information|Ask coding questions,\s*edit code,?\s*or run commands|Be specific for the best results|\bWelcome back\b|^Getting started\b|\?\s+for shortcuts\b|\bShift\+Tab\b|\bCtrl\+[A-Za-z0-9]|\btab\s+agents\b.*\bctrl\+p\b|\bescape\s+interrupt\b.*\/ commands|Press ctrl\+o to show full startup help|Pi can explain its own features and look up its docs|^Build\s*·\s*.*\bOpenCode\b|^[●•]\s*Tip\s+Run\s+\/connect\b|^(?:fd|ripgrep)\s+not found\.\s*Downloading\.\.\.|^Failed to download (?:fd|ripgrep):|^(?:\$[\d.]+\s*\([^)]*\)\s*)?\d+(?:\.\d+)?%\/\d+[kKmM]?\s*\([^)]*\)|^~\s+\d+\.\d+\.\d+$|\bworkspace\s*\(\/directory\)|\bno sandbox\b|\bauto mode on\b|\bbypass permissions\b|\bcontext left\b|(?:^|\s)\/model(?:\s|$)|^\d+\s+skills?$/i;
const LIVE_ERROR_LINE_RE =
  /^(?:[✖✗✘■●!⚠]\s*)?(?:API\s+)?(?:Error|Fatal|Request failed|Authentication failed|Rate limit exceeded|Permission denied|Unauthorized|Invalid API key)\s*[:\-]\s*\S+/i;
const WIDE_STATUS_FOOTER_RE =
  /\bno sandbox\b|\bworkspace\s*\(\/directory\)|\bbranch\b.*\bsandbox\b|\bsandbox\b.*\bbranch\b/i;
const GEMINI_READY_TITLE_RE = /^[◇✦]\s*Ready\b/i;
const DIFF_HEADER_RE = /^(?:diff --git |@@\s+[-+0-9,\s]+\s+@@|\+\+\+\s|---\s)/;
const TOOL_LINE_RE = /^([●⏺✓✔✗✘▪▸▹◆◇•*⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])\s+(.+)$/;
const JSONL_ADAPTER_BRANDS = new Set(['claude', 'codex', 'copilot']);

const STARTER_PROMPTS = [
  {
    title: 'Explain this codebase',
    prompt: "Give me a quick overview of this project's architecture and key files.",
  },
  {
    title: 'Review git diff',
    prompt: 'Review my current git status and uncommitted changes, and flag any issues.',
  },
  {
    title: 'Run tests',
    prompt: 'Run the project test suite and summarize any failures.',
  },
  {
    title: 'Recent changes',
    prompt: 'Summarize the most recent commits and what changed.',
  },
] as const;

function buildAgentLaunchPattern(brand: string): string {
  const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `(?:claude|codex|copilot|gemini|opencode|cursor|cursor-agent|kimi|qwen|grok|devin|cline|droid|amp|kiro|pi|kilo|hermes|qodercli|letta${
    escaped ? `|${escaped}` : ''
  })`;
}

function isShellBootstrapLine(line: string, brand = ''): boolean {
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
  const agentPat = buildAgentLaunchPattern(brand);
  if (
    new RegExp(
      `^(?:\\([^)]+\\)\\s*)?PS\\s+[^>]*>\\s*(?:(?:&\\s*)?(?:['"]?[^'"]*[/\\\\])?${agentPat}['"]?(?:\\s+.*)?)?$`,
      'i'
    ).test(line)
  ) {
    return true;
  }
  if (
    new RegExp(
      `^\\(base\\)\\s+PS(?:\\s+[^>]*>)?\\s*(?:(?:&\\s*)?(?:['"]?[^'"]*[/\\\\])?${agentPat}['"]?(?:\\s+.*)?)?$`,
      'i'
    ).test(line)
  ) {
    return true;
  }
  return new RegExp(
    `^[❯›>$]\\s*(?:&\\s*)?${agentPat}(?:\\s+(?:--?\\S+|resume|continue))*\\s*$`,
    'i'
  ).test(line);
}

function isStartingUp(raw: string, brand: string, terminalTitle?: string): boolean {
  if (!brand || brand === 'shell') return false;
  if (terminalTitle && GEMINI_READY_TITLE_RE.test(terminalTitle.trim())) {
    return false;
  }
  if (!raw.trim()) return true;

  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (BLOCK_ART_CHAR_RE.test(trimmed)) return false;

    const cleanLine = normalizeTuiLine(rawLine).trim();
    if (!cleanLine || PURE_BORDER_RE.test(cleanLine)) continue;
    if (isShellBootstrapLine(cleanLine, brand)) continue;
    if (/^[$>]\s*$/.test(cleanLine)) continue;

    return false;
  }

  return true;
}

function normalizeTuiLine(rawLine: string): string {
  return rawLine
    .replace(/^\s*[│┃║|]\s?/, '')
    .replace(/\s?[│┃║|]\s*$/, '')
    .replace(/\s{3,}[│┃║|]\s{2,}/g, '  ')
    .replace(LONG_RULE_RE, ' ')
    .replace(/ {4,}/g, '  ')
    .trimEnd();
}

function isDiffLine(line: string, inDiff: boolean): boolean {
  if (DIFF_HEADER_RE.test(line)) return true;
  if (inDiff && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
    return true;
  }
  if (/^[+-]\s*\S/.test(line) && !/^[+-]\s+/.test(line)) {
    return true;
  }
  return false;
}

function parseCleanTranscript(raw: string, isAiAgent = false, brand = ''): Block[] {
  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const rawLines = sanitized.split('\n');

  let start = 0;
  let end = rawLines.length - 1;
  while (start <= end && (!rawLines[start].trim() || PURE_BORDER_RE.test(rawLines[start]))) start++;
  while (end >= start && (!rawLines[end].trim() || PURE_BORDER_RE.test(rawLines[end]))) end--;

  const lines = rawLines.slice(start, end + 1);
  const blocks: Block[] = [];

  let i = 0;
  let blankStreak = 0;
  let inTipsBlock = false;
  let inPiResourceSection = false;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      blankStreak++;
      if (blankStreak > 1) {
        inTipsBlock = false;
      }
      if (inPiResourceSection) {
        inPiResourceSection = false;
      }
      if (blankStreak <= 1) {
        const last = blocks[blocks.length - 1];
        if (last && last.type === 'text') {
          last.lines.push('');
        }
      }
      i++;
      continue;
    }
    blankStreak = 0;

    if (PURE_BORDER_RE.test(trimmed) || COPILOT_TAB_BAR_RE.test(trimmed)) {
      i++;
      continue;
    }

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (fenceMatch && !(fenceMatch[1][0] === '`' && trimmed.slice(fenceMatch[1].length).includes('`'))) {
      inTipsBlock = false;
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || undefined;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const closeTrim = lines[i].trim();
        if (
          closeTrim.length >= fenceLen &&
          [...closeTrim].every((ch) => ch === fenceChar)
        ) {
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    if (
      DIFF_HEADER_RE.test(rawLine) ||
      ((rawLine.startsWith('+') || rawLine.startsWith('-')) &&
        i + 1 < lines.length &&
        (lines[i + 1].startsWith('+') ||
          lines[i + 1].startsWith('-') ||
          DIFF_HEADER_RE.test(lines[i + 1])))
    ) {
      inTipsBlock = false;
      const diffLines: string[] = [rawLine];
      i++;
      while (i < lines.length && lines[i].trim() && isDiffLine(lines[i], true)) {
        diffLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'diff', lines: diffLines });
      continue;
    }

    const unwrapped = normalizeTuiLine(rawLine);
    const cleanTrimmed = unwrapped.trim();

    if (!cleanTrimmed || PURE_BORDER_RE.test(cleanTrimmed) || COPILOT_TAB_BAR_RE.test(cleanTrimmed)) {
      i++;
      continue;
    }

    if (BARE_PROMPT_RE.test(cleanTrimmed) || TUI_PLACEHOLDER_PROMPT_RE.test(cleanTrimmed)) {
      inTipsBlock = false;
      i++;
      continue;
    }

    if (isAiAgent) {
      if (isShellBootstrapLine(cleanTrimmed, brand)) {
        inTipsBlock = false;
        i++;
        continue;
      }
      if (TIPS_HEADER_RE.test(cleanTrimmed)) {
        inTipsBlock = true;
        i++;
        continue;
      }
      if (inTipsBlock) {
        if (/^[1-5]\.\s+/.test(cleanTrimmed)) {
          i++;
          continue;
        }
        inTipsBlock = false;
      }
      if (PI_RESOURCE_SECTION_HEADER_RE.test(cleanTrimmed)) {
        inPiResourceSection = true;
        i++;
        continue;
      }
      if (inPiResourceSection) {
        i++;
        continue;
      }
      if (AI_TUI_CHROME_RE.test(cleanTrimmed) || WIDE_STATUS_FOOTER_RE.test(cleanTrimmed)) {
        i++;
        continue;
      }
    }

    const promptMatch = cleanTrimmed.match(isAiAgent ? PROMPT_RE : SHELL_PROMPT_RE);
    if (promptMatch) {
      blocks.push({ type: 'prompt', text: promptMatch[1] });
      i++;
      continue;
    }

    if (isAiAgent && LIVE_ERROR_LINE_RE.test(cleanTrimmed)) {
      blocks.push({ type: 'error', text: cleanTrimmed });
      i++;
      continue;
    }

    const toolMatch = cleanTrimmed.match(TOOL_LINE_RE);
    if (toolMatch) {
      const marker = toolMatch[1];
      const text = toolMatch[2];
      const tone =
        marker === '✓' || marker === '✔'
          ? 'success'
          : marker === '✗' || marker === '✘'
            ? 'error'
            : marker === '●' || marker === '⏺' || marker === '*' || /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(marker)
              ? 'accent'
              : 'neutral';
      blocks.push({ type: 'tool', marker, text, tone });
      i++;
      continue;
    }

    const prev = blocks[blocks.length - 1];
    if (prev && prev.type === 'text') {
      prev.lines.push(cleanTrimmed);
    } else {
      blocks.push({ type: 'text', lines: [cleanTrimmed] });
    }
    i++;
  }

  return blocks;
}

function extractLiveTerminalErrors(raw: string): string[] {
  if (!raw) return [];
  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');
  const tailLines = lines.slice(-28);
  const found: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of tailLines) {
    const cleaned = normalizeTuiLine(rawLine).trim();
    if (!cleaned || PURE_BORDER_RE.test(cleaned)) continue;
    if (AI_TUI_CHROME_RE.test(cleaned)) continue;
    if (!LIVE_ERROR_LINE_RE.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(cleaned);
    }
  }

  return found.slice(-3);
}

function ErrorAlertCard({
  text,
  model,
  label = 'Error',
}: {
  text: string;
  model?: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="rounded-2xl border border-rose-500/35 bg-rose-500/[0.09] px-3.5 py-3 text-rose-800 shadow-sm">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-800" />
          <span className="text-[11.5px] font-semibold tracking-wide text-rose-800 uppercase">
            {label}
          </span>
          {model && (
            <span className="truncate rounded-md border border-rose-400/20 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-800">
              {model}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label="Copy error"
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg border border-rose-400/20 bg-subtle px-2 text-[10.5px] font-medium text-rose-800 transition-colors hover:bg-subtle"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-800" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-rose-800 break-words [overflow-wrap:anywhere]">
        {text}
      </p>
    </div>
  );
}


function extractLiveTerminalTail(raw: string): string[] {
  if (!raw) return [];
  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');
  const meaningful: string[] = [];
  for (let i = lines.length - 1; i >= 0 && meaningful.length < 2; i--) {
    const cleaned = normalizeTuiLine(lines[i]).trim();
    if (!cleaned || PURE_BORDER_RE.test(cleaned) || COPILOT_TAB_BAR_RE.test(cleaned)) continue;
    // Skip bare shell/input prompt chrome with no text
    if (/^[❯›>$]\s*$/.test(cleaned)) continue;
    meaningful.unshift(cleaned);
  }
  return meaningful;
}

function textMatchesImage(text: string, img: DetectedImage): boolean {
  if (!text) return false;
  if (img.raw && text.includes(img.raw)) return true;
  if (img.rawMatches?.some((raw) => raw && text.includes(raw))) return true;
  if (img.kind !== 'inline' && img.src && text.includes(img.src)) return true;
  if (img.name && img.name.length >= 3) {
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const idx = text.indexOf(img.name, searchFrom);
      if (idx === -1) break;
      const before = idx > 0 ? text[idx - 1] : '';
      const after = idx + img.name.length < text.length ? text[idx + img.name.length] : '';
      if (!/[a-zA-Z0-9_-]/.test(before) && !/[a-zA-Z0-9_-]/.test(after)) {
        return true;
      }
      searchFrom = idx + img.name.length;
    }
  }
  return false;
}

function messageHaystack(msg: ChatMessage): string {
  const parts: string[] = [msg.text];
  if (msg.tools) {
    for (const tool of msg.tools) {
      if (tool.summary) parts.push(tool.summary);
      if (tool.input) parts.push(tool.input);
      if (tool.output) parts.push(tool.output);
    }
  }
  return parts.join('\n');
}

function parseTimestampMs(ts?: string): number | undefined {
  if (!ts) return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}

function InlineImageCard({
  image,
  onOpen,
}: {
  image: DetectedImage;
  onOpen: (img: DetectedImage) => void;
}) {
  const [failed, setFailed] = useState(false);
  const sizeLabel = formatBytes(image.size);

  useEffect(() => {
    setFailed(false);
  }, [image.src]);

  return (
    <div className="group overflow-hidden rounded-xl border border-line bg-white/90 shadow-md backdrop-blur-sm transition-colors hover:border-zinc-300">
      <button
        type="button"
        onClick={() => onOpen(image)}
        className="relative flex w-full items-center justify-center bg-subtle focus:outline-none"
        title={`View ${image.name}`}
      >
        {failed ? (
          <div className="flex h-32 w-full flex-col items-center justify-center gap-1.5 px-4 text-center text-muted">
            <ImageIcon className="h-5 w-5 text-muted" />
            <span className="truncate text-xs text-muted">{image.name}</span>
          </div>
        ) : (
          <img
            src={image.src}
            alt={image.name}
            loading="lazy"
            onError={() => setFailed(true)}
            className="max-h-72 w-full object-contain transition-transform duration-200 group-hover:scale-[1.01]"
          />
        )}
      </button>

      <div className="flex items-center justify-between gap-2 border-t border-line bg-subtle px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => onOpen(image)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ImageIcon className="h-3.5 w-3.5 shrink-0 text-emerald-800" />
          <span className="truncate font-mono text-[11px] font-medium text-ink">
            {image.name}
          </span>
          {sizeLabel ? (
            <span className="shrink-0 rounded-md border border-line bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-muted">
              {sizeLabel}
            </span>
          ) : image.kind === 'remote' ? (
            <span className="shrink-0 rounded-md border border-sky-500/20 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-800">
              URL
            </span>
          ) : image.kind === 'inline' ? (
            <span className="shrink-0 rounded-md border border-violet-500/20 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-800">
              Inline
            </span>
          ) : null}
        </button>

        <a
          href={image.src}
          download={image.name}
          target={image.kind === 'remote' ? '_blank' : undefined}
          rel={image.kind === 'remote' ? 'noreferrer' : undefined}
          onClick={(e) => e.stopPropagation()}
          title={image.kind === 'remote' ? 'Open image' : 'Download image'}
          aria-label={image.kind === 'remote' ? `Open ${image.name}` : `Download ${image.name}`}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-zinc-100 hover:text-ink"
        >
          {image.kind === 'remote' ? (
            <ExternalLink className="h-3.5 w-3.5" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
        </a>
      </div>
    </div>
  );
}

function ImageCardRow({
  images,
  onOpenImage,
}: {
  images: DetectedImage[];
  onOpenImage: (img: DetectedImage) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div
      className={`mt-2.5 grid gap-2.5 ${
        images.length > 1 ? 'grid-cols-1 sm:grid-cols-2' : 'max-w-lg grid-cols-1'
      }`}
    >
      {images.map((img) => (
        <InlineImageCard key={img.id} image={img} onOpen={onOpenImage} />
      ))}
    </div>
  );
}

function ThinkingDisclosure({ thinking }: { thinking: string }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] font-medium text-muted transition-colors hover:bg-zinc-100 hover:text-ink"
      >
        <ChevronRight
          className={`h-3.5 w-3.5 text-muted transition-transform duration-150 ${
            open ? 'rotate-90' : ''
          }`}
        />
        <span>Thought process</span>
      </button>
      {open && (
        <div className="mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-line bg-subtle px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap text-muted break-words [overflow-wrap:anywhere]">
          {thinking}
        </div>
      )}
    </div>
  );
}

interface StructuredQuestionGroup {
  title: string;
  options: Array<{ label: string; description?: string }>;
}

interface StructuredQuestionData {
  kind: 'ask_user' | 'questions';
  message?: string;
  groups: StructuredQuestionGroup[];
}

const QUESTION_TOOL_NAME_RE =
  /^(?:ask_user|AskUserQuestion|request_user_input|request_user_input_async|send_user_message|question)$/i;

function parseStructuredQuestionTool(tool: ChatToolCall): StructuredQuestionData | null {
  if (!QUESTION_TOOL_NAME_RE.test(tool.name.trim())) return null;
  const rawInput = tool.input?.trim();
  if (!rawInput) return null;

  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(rawInput) as unknown;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    parsed = val as Record<string, unknown>;
  } catch {
    return null;
  }

  const groups: StructuredQuestionGroup[] = [];

  // Format 1: Codex request_user_input_async / request_user_input / Claude AskUserQuestion
  // { questions: [{ title?, question?, header?, options: [string | { label?, title?, description? }] }] }
  if (Array.isArray(parsed.questions)) {
    for (const rawQ of parsed.questions) {
      if (!rawQ || typeof rawQ !== 'object') continue;
      const q = rawQ as Record<string, unknown>;
      const title =
        (typeof q.question === 'string' && q.question.trim()) ||
        (typeof q.title === 'string' && q.title.trim()) ||
        (typeof q.header === 'string' && q.header.trim()) ||
        'Choose an option';
      const opts: Array<{ label: string; description?: string }> = [];
      if (Array.isArray(q.options)) {
        for (const rawOpt of q.options) {
          if (typeof rawOpt === 'string' && rawOpt.trim()) {
            opts.push({ label: rawOpt.trim() });
          } else if (rawOpt && typeof rawOpt === 'object') {
            const o = rawOpt as Record<string, unknown>;
            const label =
              (typeof o.label === 'string' && o.label.trim()) ||
              (typeof o.title === 'string' && o.title.trim()) ||
              (typeof o.const === 'string' && o.const.trim()) ||
              '';
            const description =
              typeof o.description === 'string' && o.description.trim()
                ? o.description.trim()
                : undefined;
            if (label) opts.push({ label, description });
          }
        }
      }
      if (opts.length > 0) {
        groups.push({ title, options: opts });
      }
    }
    if (groups.length > 0) {
      return { kind: 'questions', groups };
    }
  }

  // Format 2: Copilot CLI ask_user ({ message?, requestedSchema: { properties: { ...: { title?, oneOf?, enum? } } } } or { question, choices })
  const message =
    (typeof parsed.message === 'string' && parsed.message.trim()) ||
    (typeof parsed.question === 'string' && parsed.question.trim()) ||
    undefined;

  const schema =
    parsed.requestedSchema && typeof parsed.requestedSchema === 'object'
      ? (parsed.requestedSchema as Record<string, unknown>)
      : null;
  const props =
    schema?.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, unknown>)
      : null;

  if (props) {
    for (const [key, rawField] of Object.entries(props)) {
      if (!rawField || typeof rawField !== 'object') continue;
      const field = rawField as Record<string, unknown>;
      const title =
        (typeof field.title === 'string' && field.title.trim()) ||
        (typeof field.description === 'string' && field.description.trim()) ||
        key;
      const opts: Array<{ label: string; description?: string }> = [];
      if (Array.isArray(field.oneOf)) {
        for (const rawChoice of field.oneOf) {
          if (!rawChoice || typeof rawChoice !== 'object') continue;
          const c = rawChoice as Record<string, unknown>;
          const label =
            (typeof c.title === 'string' && c.title.trim()) ||
            (typeof c.const === 'string' && c.const.trim()) ||
            '';
          if (label) opts.push({ label });
        }
      } else if (Array.isArray(field.enum)) {
        for (const v of field.enum) {
          if (typeof v === 'string' && v.trim()) opts.push({ label: v.trim() });
        }
      }
      if (opts.length > 0) {
        groups.push({ title, options: opts });
      }
    }
  } else if (Array.isArray(parsed.choices)) {
    const opts = parsed.choices
      .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      .map((label) => ({ label: label.trim() }));
    if (opts.length > 0) {
      groups.push({ title: message || 'Choose an option', options: opts });
    }
  }

  if (groups.length > 0) {
    return { kind: 'ask_user', message, groups };
  }
  return null;
}

function StructuredQuestionCard({
  data,
  toolStatus,
  canReplyDirectly,
  canControlRunningAskUser,
  onAnswerCodex,
  onQuickPrompt,
  onSendKeys,
}: {
  data: StructuredQuestionData;
  toolStatus: ChatToolCall['status'];
  canReplyDirectly: boolean;
  canControlRunningAskUser: boolean;
  onAnswerCodex?: (title: string, labels: string[], index: number) => Promise<void>;
  onQuickPrompt?: (text: string) => Promise<void>;
  onSendKeys?: (keys: string[]) => Promise<void> | void;
}) {
  const [pickedLabel, setPickedLabel] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const interactive =
    !pickedLabel &&
    (Boolean(onAnswerCodex) || (canControlRunningAskUser && Boolean(onSendKeys)) ||
      (canReplyDirectly && Boolean(onQuickPrompt)));

  const handlePick = async (optIndex: number, label: string) => {
    if (!interactive || sending) return;
    setSending(true);
    setFailed(false);
    try {
      if (onAnswerCodex) {
        const group = data.groups[0];
        await onAnswerCodex(group.title, group.options.map((opt) => opt.label), optIndex);
      } else if (canControlRunningAskUser && onSendKeys) {
        await onSendKeys([...Array.from({ length: optIndex }, () => 'Down'), 'Enter']);
      } else if (canReplyDirectly && onQuickPrompt) {
        await onQuickPrompt(label);
      }
      setPickedLabel(label);
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      data-testid="structured-question-card"
      className={`rounded-2xl border px-3.5 py-2.5 ${
        interactive
          ? 'border-emerald-500/30 bg-emerald-500/[0.06]'
          : 'border-line bg-white/90'
      }`}
    >
      {data.message && (
        <p className="mb-1.5 text-[13px] font-medium text-ink">{data.message}</p>
      )}
      <div className="space-y-2">
        {data.groups.map((group, gIdx) => (
          <div key={gIdx} className="space-y-1.5">
            {group.title && group.title !== data.message && (
              <div className="text-[12px] font-semibold text-body">{group.title}</div>
            )}
            <div className="flex flex-col gap-1.5">
              {group.options.map((opt, optIdx) => {
                const isPicked = pickedLabel === opt.label;
                if (interactive) {
                  return (
                    <button
                      key={optIdx}
                      type="button"
                      data-testid="structured-question-option"
                      disabled={sending}
                      onClick={() => void handlePick(optIdx, opt.label)}
                      className="flex w-full flex-col items-start rounded-xl border border-line bg-white px-3 py-2 text-left transition-colors hover:border-emerald-400/40 hover:bg-emerald-500/12 active:scale-[0.99]"
                    >
                      <span className="text-[13px] font-medium text-ink">{opt.label}</span>
                      {opt.description && (
                        <span className="mt-0.5 text-[11.5px] text-muted">{opt.description}</span>
                      )}
                    </button>
                  );
                }
                return (
                  <div
                    key={optIdx}
                    data-testid="structured-question-option"
                    className={`flex w-full flex-col items-start rounded-xl border px-3 py-1.5 text-left ${
                      isPicked
                        ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-800'
                        : 'border-line bg-subtle text-body'
                    }`}
                  >
                    <span className="text-[12.5px]">{opt.label}</span>
                    {opt.description && (
                      <span className="mt-0.5 text-[11px] text-muted">{opt.description}</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {canControlRunningAskUser && onSendKeys && !pickedLabel && (
        <div className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2">
          <span className="text-[11px] text-muted">Tap an option to answer</span>
          <button
            type="button"
            disabled={sending}
            onClick={async () => {
              try { await onSendKeys(['Escape']); } catch { setFailed(true); }
            }}
            className="rounded-lg border border-line bg-subtle px-2.5 py-1 text-[11px] font-medium text-body hover:bg-zinc-100 hover:text-ink"
          >
            Esc
          </button>
        </div>
      )}
      {sending && <p role="status" className="mt-2 text-xs text-muted">Confirming selection…</p>}
      {failed && <p role="alert" className="mt-2 text-xs text-rose-800">Answer not confirmed. Check the session before retrying.</p>}
      {pickedLabel && (
        <div className="mt-2 flex items-center gap-1.5 text-[11.5px] text-emerald-800">
          <Check className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">Sent: {pickedLabel}</span>
        </div>
      )}
      {!interactive && !pickedLabel && toolStatus === 'running' && (
        <div className="mt-1.5 text-[11px] text-muted">Use the option panel below to respond</div>
      )}
    </div>
  );
}

function diffLineClass(line: string): string {
  if (line.startsWith('@@') || line.startsWith('diff --git')) return 'bg-sky-500/10 text-sky-800';
  if (/^(?:\+\+\+|---)(?:\s|$)/.test(line) || /^\*\*\* (?:Begin|End|Update|Add|Delete|Move)\b/.test(line)) {
    return 'font-semibold text-muted';
  }
  if (line.startsWith('+')) return 'bg-emerald-500/12 text-emerald-800';
  if (line.startsWith('-')) return 'bg-rose-500/12 text-rose-800';
  return 'text-body';
}

/** Unified diffs (Codex file changes) and apply_patch bodies. */
const TOOL_DIFF_RE = /^(?:@@|--- \S|\+\+\+ \S|\*\*\* (?:Begin Patch|Update File:|Add File:|Delete File:))/m;

function ToolDetailText({ text }: { text: string }) {
  if (!TOOL_DIFF_RE.test(text)) {
    return (
      <pre className="overflow-x-auto rounded-lg bg-subtle p-2.5 font-mono text-[11.5px] leading-relaxed text-body whitespace-pre">
        {text}
      </pre>
    );
  }
  return (
    <div
      data-testid="tool-diff"
      className="overflow-x-auto rounded-lg bg-subtle py-1.5 font-mono text-[11.5px] leading-relaxed"
    >
      {text.split('\n').map((line, idx) => (
        <div key={idx} className={`px-2.5 whitespace-pre ${diffLineClass(line)}`}>
          {line || ' '}
        </div>
      ))}
    </div>
  );
}

const COMMAND_TOOL_RE = /^(?:shell|bash|exec|exec_command|shell_command|powershell|run_in_terminal|write_stdin)$/i;
const EDIT_TOOL_RE = /^(?:edit|write|multiedit|notebookedit|apply_patch|create|str_replace|str_replace_editor|insert)$/i;
const READ_TOOL_RE = /^(?:read|view|view image|glob|grep|ls|list|read_file|list_dir|find)$/i;

/** One line for a run of tool steps: "Ran 12 commands · 2 edits · 3 reads · 4 other steps". */
function summarizeToolSteps(tools: ChatToolCall[]): string {
  let commands = 0;
  let edits = 0;
  let reads = 0;
  let other = 0;
  for (const tool of tools) {
    if (COMMAND_TOOL_RE.test(tool.name)) commands++;
    else if (EDIT_TOOL_RE.test(tool.name)) edits++;
    else if (READ_TOOL_RE.test(tool.name)) reads++;
    else other++;
  }
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const parts: string[] = [];
  if (commands) parts.push(`Ran ${plural(commands, 'command')}`);
  if (edits) parts.push(plural(edits, 'edit'));
  if (reads) parts.push(plural(reads, 'read'));
  if (other) parts.push(parts.length ? `${plural(other, 'other step')}` : plural(other, 'step'));
  return parts.join(', ');
}

// A turn can span many assistant messages. Anchor its steps on the first tool
// message so expanding them survives new output. Keep questions and errors in place.
function groupTurnSteps(messages: ChatMessage[]) {
  let steps: ChatToolCall[] | undefined;
  return messages.map((message) => {
    if (message.role === 'user') steps = undefined;
    const pinned: ChatToolCall[] = [];
    let group: ChatToolCall[] | undefined;
    for (const tool of message.tools ?? []) {
      if (tool.status === 'error' || QUESTION_TOOL_NAME_RE.test(tool.name.trim())) {
        pinned.push(tool);
      } else {
        if (!steps) {
          steps = [];
          group = steps;
        }
        steps.push(tool);
      }
    }
    return { group, pinned };
  });
}

function ToolFold({ tools }: { tools: ChatToolCall[] }) {
  const running = tools.filter((tool) => tool.status === 'running').length;
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        data-testid="tool-fold"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex min-h-8 max-w-full items-center gap-1.5 text-left text-xs text-muted hover:text-ink"
      >
        {running > 0 && <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />}
        <span className="min-w-0 truncate">
          {running ? `${tools.length} ${tools.length === 1 ? 'step' : 'steps'}, ${running} running` : summarizeToolSteps(tools)}
        </span>
        <ChevronRight
          className={`h-3 w-3 shrink-0 text-muted transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
        />
      </button>
      {open && (
        <div className="mt-1.5 flex flex-col gap-1.5 border-l border-line pl-2.5">
          {tools.map((tool) => <ToolCallPill key={tool.id} tool={tool} />)}
        </div>
      )}
    </div>
  );
}

function ToolCallPill({ tool }: { tool: ChatToolCall }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const hasDetails = Boolean(tool.input?.trim() || tool.output?.trim());

  const handleCopy = useCallback(async () => {
    const payload = [
      tool.input ? `Input:\n${tool.input}` : '',
      tool.output ? `Output:\n${tool.output}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }, [tool.input, tool.output]);

  const statusIcon =
    tool.status === 'done' ? (
      <Check className="h-3.5 w-3.5 shrink-0 text-emerald-800 stroke-[2.5]" />
    ) : tool.status === 'error' ? (
      <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-800" />
    ) : (
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-800" />
    );

  const label = tool.summary && tool.summary !== tool.name
    ? `${tool.name} · ${tool.summary}`
    : tool.summary || tool.name;

  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        onClick={() => hasDetails && setOpen((v) => !v)}
        disabled={!hasDetails}
        className={`inline-flex max-w-full items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-[12px] transition-colors ${
          tool.status === 'error'
            ? 'border-rose-500/25 bg-rose-500/[0.08] text-rose-800'
            : tool.status === 'running'
              ? 'border-violet-500/25 bg-violet-500/[0.08] text-violet-800'
              : 'border-line bg-white text-body'
        } ${hasDetails ? 'cursor-pointer hover:border-zinc-300 hover:bg-subtle active:scale-[0.99]' : 'cursor-default'}`}
      >
        {statusIcon}
        <span className="min-w-0 truncate font-mono text-[11.5px]">{label}</span>
        {hasDetails && (
          <ChevronRight
            className={`h-3 w-3 shrink-0 text-muted transition-transform duration-150 ${
              open ? 'rotate-90' : ''
            }`}
          />
        )}
      </button>

      {open && hasDetails && (
        <div className="mt-1.5 overflow-hidden rounded-xl border border-line bg-subtle">
          <div className="flex items-center justify-between border-b border-line bg-subtle px-3 py-1.5">
            <span className="truncate font-mono text-[11px] font-medium text-muted">
              {tool.name}
            </span>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted hover:bg-zinc-100 hover:text-ink"
            >
              {copied ? (
                <>
                  <Check className="h-3 w-3 text-emerald-800" />
                  <span className="text-emerald-800">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </>
              )}
            </button>
          </div>
          <div className="max-h-64 space-y-2.5 overflow-y-auto p-3">
            {tool.input?.trim() && (
              <div>
                <div className="mb-1 text-[10px] font-semibold tracking-wider text-muted uppercase">
                  Input
                </div>
                <ToolDetailText text={tool.input} />
              </div>
            )}
            {tool.output?.trim() && (
              <div>
                <div className="mb-1 text-[10px] font-semibold tracking-wider text-muted uppercase">
                  Output
                </div>
                <pre className="overflow-x-auto rounded-lg bg-subtle p-2.5 font-mono text-[11.5px] leading-relaxed text-body whitespace-pre">
                  {tool.output}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function CleanReaderView({
  clean,
  chat,
  pane,
  expectedBrand,
  tabLabel,
  fontSize,
  detectedImages,
  activeSlashCommand,
  onDismissSlashCommand,
  onSendKeys,
  onOpenImage,
  onAnswerCodex,
  onQuickPrompt,
  onSwitchToTerm,
  onCopyResponse,
  onReadPaneText,
  chatIsCached = false,
}: CleanReaderViewProps) {
  const desktopControls = useDesktopControls();
  const [starterError, setStarterError] = useState(false);
  const renderResponse = (text: string) => (
    <>
      <MarkdownContent content={text} className="text-[1em]" />
      <button
        type="button"
        aria-label="Copy response"
        title="Copy response"
        onClick={() => onCopyResponse(text)}
        className="-ml-2 mt-0.5 flex h-10 w-10 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-ink active:bg-subtle"
      >
        <Copy className="h-4 w-4" />
      </button>
    </>
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [copiedBlockIndex, setCopiedBlockIndex] = useState<number | null>(null);
  const [dismissedAutoSig, setDismissedAutoSig] = useState<string | null>(null);

  const agentMeta = getAgentMeta(pane, tabLabel ? { label: tabLabel } : undefined);
  const inferredTabBrand: AgentBrand | null = useMemo(
    () => inferAgentBrandFromText(tabLabel),
    [tabLabel]
  );

  const effectiveBrand: AgentBrand =
    chat?.source && chat.source !== 'shell'
      ? getAgentTheme(chat.source).brand
      : agentMeta.isAiAgent
        ? agentMeta.brand
        : expectedBrand && expectedBrand !== 'shell'
          ? getAgentTheme(expectedBrand).brand
          : inferredTabBrand ?? 'shell';

  const activeTheme = getAgentTheme(effectiveBrand);
  const isAiAgent = activeTheme.isAiAgent;
  const hasChat = Boolean(chat && chat.messages.length > 0);
  const blocks = useMemo(
    () => (hasChat ? [] : parseCleanTranscript(clean, isAiAgent, effectiveBrand)),
    [hasChat, clean, isAiAgent, effectiveBrand]
  );

  // Map images to chat messages when in chat mode
  const { messageImageMap, chatTrailingImages } = useMemo(() => {
    const map = new Map<string, DetectedImage[]>();
    const trailing: DetectedImage[] = [];
    if (!hasChat || !chat) {
      return { messageImageMap: map, chatTrailingImages: trailing };
    }

    const haystacks = chat.messages.map((m) => ({ id: m.id, role: m.role, text: messageHaystack(m) }));

    for (const img of detectedImages) {
      if (img.kind === 'inline') {
        trailing.push(img);
        continue;
      }
      let matchedId: string | null = null;
      let fallbackUserId: string | null = null;
      for (const h of haystacks) {
        if (textMatchesImage(h.text, img)) {
          if (h.role === 'assistant') {
            matchedId = h.id;
          } else {
            fallbackUserId = h.id;
          }
        }
      }
      const targetId = matchedId ?? fallbackUserId;
      if (!targetId) {
        trailing.push(img);
      } else {
        const arr = map.get(targetId) ?? [];
        arr.push(img);
        map.set(targetId, arr);
      }
    }

    return { messageImageMap: map, chatTrailingImages: trailing };
  }, [hasChat, chat, detectedImages]);

  // Map images to transcript blocks in fallback mode
  const { lineImageMap, blockImageMap, trailingImages } = useMemo(() => {
    const lineMap = new Map<string, DetectedImage[]>();
    const blockMap = new Map<number, DetectedImage[]>();
    const trailing: DetectedImage[] = [];
    if (hasChat) {
      return { lineImageMap: lineMap, blockImageMap: blockMap, trailingImages: trailing };
    }

    for (const img of detectedImages) {
      if (img.kind === 'inline') {
        trailing.push(img);
        continue;
      }

      let bestNonPrompt: { kind: 'line'; key: string } | { kind: 'block'; idx: number } | null = null;
      let bestPrompt: { kind: 'block'; idx: number } | null = null;

      for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const block = blocks[bIdx];
        if (block.type === 'text') {
          for (let lIdx = 0; lIdx < block.lines.length; lIdx++) {
            if (textMatchesImage(block.lines[lIdx], img)) {
              bestNonPrompt = { kind: 'line', key: `${bIdx}:${lIdx}` };
            }
          }
        } else if (block.type === 'prompt') {
          if (textMatchesImage(block.text, img)) {
            bestPrompt = { kind: 'block', idx: bIdx };
          }
        } else if (block.type === 'tool') {
          if (textMatchesImage(block.text, img)) {
            bestNonPrompt = { kind: 'block', idx: bIdx };
          }
        } else if (block.type === 'code') {
          if (textMatchesImage(block.content, img)) {
            bestNonPrompt = { kind: 'block', idx: bIdx };
          }
        } else if (block.type === 'diff') {
          if (block.lines.some((l) => textMatchesImage(l, img))) {
            bestNonPrompt = { kind: 'block', idx: bIdx };
          }
        }
      }

      const target = bestNonPrompt ?? bestPrompt;
      if (!target) {
        trailing.push(img);
      } else if (target.kind === 'line') {
        const arr = lineMap.get(target.key) ?? [];
        arr.push(img);
        lineMap.set(target.key, arr);
      } else {
        const arr = blockMap.get(target.idx) ?? [];
        arr.push(img);
        blockMap.set(target.idx, arr);
      }
    }

    return {
      lineImageMap: lineMap,
      blockImageMap: blockMap,
      trailingImages: trailing,
    };
  }, [hasChat, blocks, detectedImages]);

  const turnSteps = useMemo(() => groupTurnSteps(chat?.messages ?? []), [chat?.messages]);
  const liveTailLines = useMemo(() => {
    if (pane.agent_status !== 'blocked') return [];
    return extractLiveTerminalTail(clean);
  }, [pane.agent_status, clean]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setShowJumpButton(false);
    // Keep the selected answer visible above the keyboard, even in a long picker.
    const choice = el.querySelector<HTMLElement>('[data-selected="true"]');
    if (choice && !smooth) {
      const bounds = el.getBoundingClientRect();
      const top = el.closest('main')?.querySelector('header')?.getBoundingClientRect().bottom ?? bounds.top;
      const rect = choice.getBoundingClientRect();
      el.scrollTop += rect.top + rect.height / 2 - (Math.max(bounds.top, top) + bounds.bottom) / 2;
      return;
    }
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }, []);

  // Re-pin when switching panes
  useEffect(() => {
    pinnedRef.current = true;
    setShowJumpButton(false);
    const id = requestAnimationFrame(() => scrollToBottom(false));
    return () => cancelAnimationFrame(id);
  }, [pane.pane_id, scrollToBottom]);

  // Stick to bottom on new output while pinned
  const chatSignature = chat
    ? `${chat.sessionId}:${chat.updatedAt}:${chat.messages.length}:${chat.messages[chat.messages.length - 1]?.text.length ?? 0}`
    : '';
  useEffect(() => {
    if (pinnedRef.current) {
      const id = requestAnimationFrame(() => scrollToBottom(false));
      return () => cancelAnimationFrame(id);
    }
  }, [
    clean,
    chatSignature,
    detectedImages.length,
    pane.agent_status,
    activeSlashCommand?.sentAt,
    scrollToBottom,
  ]);

  // Content can grow after it arrived (a diagram drawn once Mermaid loads, an image loading): stay at the bottom
  // while pinned.
  useEffect(() => {
    const content = scrollRef.current?.firstElementChild;
    if (!content || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (!pinnedRef.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => scrollToBottom(false));
    });
    observer.observe(content);
    if (scrollRef.current) observer.observe(scrollRef.current);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [hasChat, pane.pane_id, scrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const choice = el.querySelector<HTMLElement>('[data-selected="true"]');
    const viewport = el.getBoundingClientRect();
    const rect = choice?.getBoundingClientRect();
    const isNearBottom = distanceFromBottom <= 80 ||
      Boolean(rect && rect.top >= viewport.top && rect.bottom <= viewport.bottom);
    pinnedRef.current = isNearBottom;
    setShowJumpButton(!isNearBottom);
  }, []);

  const copyBlock = useCallback(async (text: string, blockIdx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedBlockIndex(blockIdx);
      window.setTimeout(() => setCopiedBlockIndex((cur) => (cur === blockIdx ? null : cur)), 1500);
    } catch {
      // Clipboard unavailable
    }
  }, []);

  const hasDedicatedAdapter = JSONL_ADAPTER_BRANDS.has(effectiveBrand);
  const hasConversationBlocks = blocks.length > 0;
  const assistantLabel = activeTheme.label;
  // The model and reasoning effort the agent uses now, and the replies where they changed
  // (only changes are marked, so a long chat isn't stamped on every reply).
  const modelChanges = useMemo(() => {
    const changes = new Map<string, string>();
    if (!desktopControls) return changes;
    let previous = '';
    for (const m of chat?.messages ?? []) {
      if (m.role !== 'assistant') continue;
      const label = formatModelEffort({ model: m.model, effort: m.effort });
      if (!label) continue;
      if (previous && label !== previous) changes.set(m.id, label);
      previous = label;
    }
    return changes;
  }, [chat?.messages, desktopControls]);
  const isWorking = pane.agent_status === 'working';
  const isBlocked = pane.agent_status === 'blocked';
  // Queued messages are visible in Codex's live pane before they enter its transcript.
  const queued = effectiveBrand === 'codex' && isWorking &&
    /^\s*(?:•\s*)?Messages to be submitted after next tool call\b/im.test(clean);
  const cleanIsBooting = useMemo(
    () => isStartingUp(clean, effectiveBrand, pane.terminal_title_stripped),
    [clean, effectiveBrand, pane.terminal_title_stripped]
  );
  const liveTerminalErrors = useMemo(
    () => (isAiAgent ? extractLiveTerminalErrors(clean) : []),
    [isAiAgent, clean]
  );

  // Deduplicate live terminal errors against the most recent chat messages so we never double-render
  const unshownTerminalErrors = useMemo(() => {
    if (liveTerminalErrors.length === 0) return [];
    if (!hasChat || !chat) return liveTerminalErrors;
    const recentChatText = chat.messages
      .slice(-3)
      .map((m) => m.text.toLowerCase())
      .join('\n');
    return liveTerminalErrors.filter((errLine) => {
      const normalized = errLine.replace(/^(?:[✖✗✘■●!⚠]\s*)?(?:API\s+)?error\s*[:\-]\s*/i, '').trim().toLowerCase();
      return !recentChatText.includes(normalized);
    });
  }, [liveTerminalErrors, hasChat, chat]);

  const rawInteractivePanel = useMemo(
    () => (isAiAgent ? extractInteractiveCommandPanel(clean, effectiveBrand, activeSlashCommand) : null),
    [isAiAgent, clean, effectiveBrand, activeSlashCommand]
  );

  const interactivePanel = useMemo(() => {
    if (!rawInteractivePanel) return null;
    if (!rawInteractivePanel.waiting && rawInteractivePanel.signature === dismissedAutoSig) {
      return null;
    }
    return rawInteractivePanel;
  }, [rawInteractivePanel, dismissedAutoSig]);

  // Answers are worked out from the pane's screen as it is when the tap lands, not as painted.
  const revalidateInteractivePanel = useMemo(
    () =>
      onReadPaneText
        ? async () => {
            const text = await onReadPaneText();
            return text == null
              ? null
              : extractInteractiveCommandPanel(text, effectiveBrand, activeSlashCommand);
          }
        : undefined,
    [onReadPaneText, effectiveBrand, activeSlashCommand]
  );

  const wasInteractiveRef = useRef(false);

  // Reset dismissed signature & interactive tracking whenever the user sends a fresh /command
  useEffect(() => {
    wasInteractiveRef.current = false;
    if (activeSlashCommand?.sentAt) {
      setDismissedAutoSig(null);
    }
  }, [activeSlashCommand?.sentAt]);

  // Track when an active slash command entered an interactive picker (e.g. /model), and automatically
  // dismiss the card once the TUI exits the picker (350ms settle supports 2-step menus like Codex)
  useEffect(() => {
    if (!activeSlashCommand) {
      wasInteractiveRef.current = false;
      return;
    }
    if (rawInteractivePanel && !rawInteractivePanel.waiting && rawInteractivePanel.isInteractive) {
      wasInteractiveRef.current = true;
      return;
    }
    if (
      wasInteractiveRef.current &&
      (!rawInteractivePanel || rawInteractivePanel.waiting || !rawInteractivePanel.isInteractive)
    ) {
      const timer = window.setTimeout(() => {
        wasInteractiveRef.current = false;
        onDismissSlashCommand?.();
      }, 350);
      return () => window.clearTimeout(timer);
    }
  }, [activeSlashCommand, rawInteractivePanel, onDismissSlashCommand]);

  useEffect(() => {
    if (!rawInteractivePanel && dismissedAutoSig !== null) {
      setDismissedAutoSig(null);
    }
  }, [rawInteractivePanel, dismissedAutoSig]);

  const handleDismissInteractivePanel = useCallback(() => {
    if (rawInteractivePanel && !rawInteractivePanel.waiting) {
      setDismissedAutoSig(rawInteractivePanel.signature);
    }
    onDismissSlashCommand?.();
  }, [rawInteractivePanel, onDismissSlashCommand]);

  // Only the current turn can be waiting for a reply.
  const lastPrompt = chat?.messages.map((message) => message.role).lastIndexOf('user') ?? -1;
  const currentSteps = turnSteps.slice(lastPrompt + 1);
  const hasQuestion = currentSteps.some(({ pinned }) => pinned.some((tool) =>
    tool.status !== 'error' && parseStructuredQuestionTool(tool) &&
    (tool.status === 'running' || tool.name === 'request_user_input_async' || isQuestionAnsweredByPrompt(tool.name))
  ));
  const hasRunningSteps = currentSteps.some(({ group }) => group?.some((tool) => tool.status === 'running'));

  const showWelcomeCanvas =
    !hasChat &&
    isAiAgent &&
    !isBlocked &&
    detectedImages.length === 0 &&
    liveTerminalErrors.length === 0 &&
    !interactivePanel &&
    (hasDedicatedAdapter || !hasConversationBlocks);
  const startingUp = showWelcomeCanvas && !isWorking && cleanIsBooting;
  const welcomeTitle = activeTheme.displayName;
  const folderName = basenamePath(pane.cwd);
  const workingDotClass = activeTheme.dotClass;
  const readerFontPx = Math.max(13, Math.min(19, fontSize + 2));

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-canvas">
      {/* A saved copy is on screen until the live transcript arrives */}
      {chatIsCached && hasChat && (
        <div className="pointer-events-none absolute top-[calc(var(--safe-top-effective,0px)+3.35rem)] left-1/2 z-20 -translate-x-1/2 sm:top-[3.6rem]">
          <span
            data-testid="chat-cached-badge"
            role="status"
            className="surface-glass inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-[11px] font-medium text-body shadow-lg"
          >
            <Loader2 className="h-3 w-3 animate-spin text-muted" />
            Updating…
          </span>
        </div>
      )}

      {/* Main Scroll Region */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto overflow-x-hidden"
      >
        {hasChat && chat ? (
          <div className="mx-auto max-w-3xl space-y-4 px-4 pt-[calc(var(--safe-top-effective,0px)+3.5rem)] pb-4 sm:px-5 sm:pt-16">
            {chat.messages.map((msg, msgIdx) => {
              const attachedImages = messageImageMap.get(msg.id);
              const tsMs = parseTimestampMs(msg.timestamp);
              const relTime = tsMs ? formatRelativeTime(tsMs) : '';
              const { group, pinned } = turnSteps[msgIdx];

              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="flex flex-col items-end">
                    <div className="user-message max-w-[85%] rounded-2xl rounded-br-sm border border-line bg-reply px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-ink break-words [overflow-wrap:anywhere]">
                      {msg.text}
                    </div>
                    {attachedImages && (
                      <div className="w-full max-w-[85%]">
                        <ImageCardRow images={attachedImages} onOpenImage={onOpenImage} />
                      </div>
                    )}
                  </div>
                );
              }

              if (!group && !pinned.length && !msg.text.trim() && !msg.thinking?.trim() &&
                  !attachedImages?.length && !modelChanges.has(msg.id)) return null;

              return (
                <div key={msg.id} className="min-w-0 space-y-2">
                  {desktopControls && (
                    <div className="flex items-center gap-2">
                      <span
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${activeTheme.avatarClass}`}
                      >
                        {activeTheme.iconKind === 'sparkles' ? (
                          <Sparkles className="h-3 w-3" />
                        ) : (
                          <Terminal className="h-3 w-3" />
                        )}
                      </span>
                      <span className="text-[12.5px] font-semibold text-ink">
                        {assistantLabel}
                      </span>
                      {relTime && <span className="text-[11px] text-muted">{relTime}</span>}
                      {modelChanges.get(msg.id) && (
                        <span
                          data-testid="reply-model-change"
                          className="min-w-0 truncate font-mono text-[11px] text-muted"
                        >
                          · {modelChanges.get(msg.id)}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Collapsible Thinking */}
                  {msg.thinking?.trim() && <ThinkingDisclosure thinking={msg.thinking} />}

                  {group && <ToolFold tools={group} />}
                  {pinned.map((tool) => {
                    const questionData = parseStructuredQuestionTool(tool);
                    if (!questionData || tool.status === 'error') {
                      return <ToolCallPill key={tool.id} tool={tool} />;
                    }
                    const isCodexQuestion = tool.name === 'request_user_input_async';
                    if (!isCodexQuestion && msgIdx > lastPrompt && interactivePanel?.isInteractive) return null;
                    // A saved copy may be out of date: it never answers anything.
                    const canControlRunningAskUser = Boolean(
                      questionData.kind === 'ask_user' && msgIdx > lastPrompt &&
                        tool.status === 'running' &&
                        !interactivePanel &&
                        !chatIsCached &&
                        onSendKeys
                    );
                    const canReplyDirectly = Boolean(
                      questionData.kind === 'questions' &&
                        isQuestionAnsweredByPrompt(tool.name) &&
                        msgIdx > lastPrompt &&
                        !interactivePanel &&
                        !chatIsCached &&
                        onQuickPrompt
                    );
                    return (
                      <StructuredQuestionCard
                        key={tool.id}
                        data={questionData}
                        onAnswerCodex={isCodexQuestion && !chatIsCached && msgIdx > lastPrompt &&
                          questionData.groups.length === 1 ? onAnswerCodex : undefined}
                        toolStatus={tool.status}
                        canReplyDirectly={canReplyDirectly}
                        canControlRunningAskUser={canControlRunningAskUser}
                        onQuickPrompt={onQuickPrompt}
                        onSendKeys={onSendKeys}
                      />
                    );
                  })}

                  {/* Assistant Error Card or Markdown Prose */}
                  {msg.text.trim() &&
                    (msg.isError ? (
                      <ErrorAlertCard text={msg.text} model={msg.model} />
                    ) : (
                      <div style={{ fontSize: `${readerFontPx}px` }}>
                        {renderResponse(msg.text)}
                      </div>
                    ))}

                  {/* Inline images referenced in this turn */}
                  {attachedImages && (
                    <ImageCardRow images={attachedImages} onOpenImage={onOpenImage} />
                  )}
                </div>
              );
            })}

            {/* Unmatched / inline terminal images */}
            {chatTrailingImages.length > 0 && (
              <div className="rounded-2xl border border-line bg-white/90 p-3">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                    <ImageIcon className="h-3.5 w-3.5 text-emerald-800" />
                    <span>Generated Images</span>
                  </div>
                  <span className="rounded-md border border-line bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-muted">
                    {chatTrailingImages.length}
                  </span>
                </div>
                <div
                  className={`grid gap-2.5 ${
                    chatTrailingImages.length > 1
                      ? 'grid-cols-1 sm:grid-cols-2'
                      : 'max-w-lg grid-cols-1'
                  }`}
                >
                  {chatTrailingImages.map((img) => (
                    <InlineImageCard key={img.id} image={img} onOpen={onOpenImage} />
                  ))}
                </div>
              </div>
            )}

            {/* Live /command output & interactive TUI menu card (e.g. /model, /status, /help) */}
            {interactivePanel && (
              <InteractiveCommandCard
                panel={interactivePanel}
                onSendKeys={onSendKeys}
                onDismiss={handleDismissInteractivePanel}
                onSwitchToTerm={onSwitchToTerm}
                revalidate={revalidateInteractivePanel}
              />
            )}

            {/* Live terminal-only errors not yet written to transcript */}
            {unshownTerminalErrors.length > 0 && (
              <div className="space-y-2">
                {unshownTerminalErrors.map((errText, idx) => (
                  <ErrorAlertCard key={`live-err-${idx}`} text={errText} label="Agent Error" />
                ))}
              </div>
            )}

            {!interactivePanel && !hasQuestion && isBlocked && (
              <div role="status" className="space-y-1 text-sm text-amber-800">
                <p className="font-medium">Waiting for your reply</p>
                {liveTailLines.map((line, idx) => (
                  <p key={idx} className="break-words font-mono text-xs text-body">{line}</p>
                ))}
              </div>
            )}
            {queued && (
              <p role="status" className="text-sm text-muted">
                Message queued. Codex will read it after the current tool finishes.
              </p>
            )}
            {!queued && !interactivePanel && !hasQuestion && isWorking && !hasRunningSteps && (
              <div role="status" className="flex items-center gap-2 text-sm text-muted">
                <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />
                Working…
              </div>
            )}

            <div className="h-4 shrink-0" />
          </div>
        ) : showWelcomeCanvas ? (
          <div className="flex min-h-full flex-col items-center justify-center px-5 pt-[calc(var(--safe-top-effective,0px)+4.5rem)] pb-8 text-center">
            <div
              className={`mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border ${activeTheme.avatarClass}`}
            >
              {activeTheme.iconKind === 'sparkles' ? (
                <Sparkles className="h-6 w-6" />
              ) : (
                <Terminal className="h-6 w-6" />
              )}
            </div>

            <h3 className="text-lg font-semibold tracking-tight text-ink">
              {welcomeTitle}
            </h3>

            <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
              {folderName && (
                <span className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-line bg-white px-2.5 py-1 text-[11.5px] font-medium text-body">
                  <Folder className="h-3 w-3 shrink-0 text-muted" />
                  <span className="truncate">{folderName}</span>
                </span>
              )}
              {isWorking ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-white px-2.5 py-1 text-[11.5px] font-medium text-ink">
                  <span className="relative flex h-2 w-2 shrink-0">
                    <span
                      className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${workingDotClass}`}
                    />
                    <span className={`relative inline-flex h-2 w-2 rounded-full ${workingDotClass}`} />
                  </span>
                  <span>{assistantLabel} is working…</span>
                </span>
              ) : startingUp ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-white px-2.5 py-1 text-[11.5px] font-medium text-muted">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted" />
                  <span>Starting {assistantLabel}…</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-medium text-emerald-800">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  <span>Ready</span>
                </span>
              )}
            </div>

            <p className="mt-3 max-w-sm text-[13px] leading-relaxed text-muted">
              {startingUp
                ? `Launching ${welcomeTitle} in ${folderName || 'your workspace'}…`
                : 'Ask anything about this codebase or pick a quick start below.'}
            </p>

            {starterError && <p role="alert" className="mt-2 text-sm text-rose-800">Send not confirmed.</p>}
            <div className="mt-6 grid w-full max-w-md grid-cols-1 gap-2 sm:grid-cols-2">
              {STARTER_PROMPTS.map((item) => (
                <button
                  key={item.title}
                  type="button"
                  disabled={startingUp || isWorking}
                  onClick={async () => {
                    setStarterError(false);
                    try { await onQuickPrompt?.(item.prompt); } catch { setStarterError(true); }
                  }}
                  className="rounded-2xl border border-line bg-white px-3.5 py-3 text-left transition-all hover:border-zinc-300 hover:bg-subtle active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <div className="text-[13px] font-medium text-ink">{item.title}</div>
                  <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-muted">
                    {item.prompt}
                  </div>
                </button>
              ))}
            </div>

            {clean.trim() && onSwitchToTerm && (
              <button
                type="button"
                onClick={onSwitchToTerm}
                className="mt-6 inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:bg-zinc-100 hover:text-body active:scale-95"
              >
                <Terminal className="h-3.5 w-3.5" />
                <span>Inspect startup terminal</span>
              </button>
            )}
          </div>
        ) : blocks.length === 0 && detectedImages.length === 0 && !interactivePanel ? (
          <div className="flex h-full flex-col items-center justify-center px-6 py-12 text-center text-muted">
            <TerminalSquare className="mb-2.5 h-7 w-7 text-muted" />
            <p className="text-sm font-medium text-body">Ready for your message</p>
            <p className="mt-1 max-w-xs text-xs leading-relaxed text-muted">
              Send a prompt below to get started.
            </p>
          </div>
        ) : (
          /* Clean Mobile Transcript Fallback (Shell / Copilot / Fresh Pane) */
          <div
            className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 pt-[calc(var(--safe-top-effective,0px)+3.5rem)] pb-4 sm:px-5 sm:pt-16"
            style={{ fontSize: `${Math.max(13, Math.min(18, fontSize + 1))}px` }}
          >
            {interactivePanel ? (
              <InteractiveCommandCard
                panel={interactivePanel}
                onSendKeys={onSendKeys}
                onDismiss={handleDismissInteractivePanel}
                onSwitchToTerm={onSwitchToTerm}
                revalidate={revalidateInteractivePanel}
              />
            ) : (
              blocks.map((block, idx) => {
              const attachedBlockImages = blockImageMap.get(idx);

              if (block.type === 'prompt') {
                return (
                  <div key={idx} className="flex flex-col items-end">
                    <div className="user-message max-w-[88%] rounded-2xl rounded-br-sm border border-line bg-reply px-3.5 py-2 text-[14.5px] leading-relaxed text-ink break-words [overflow-wrap:anywhere]">
                      {block.text}
                    </div>
                    {attachedBlockImages && (
                      <div className="w-full max-w-[88%]">
                        <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                      </div>
                    )}
                  </div>
                );
              }

              if (block.type === 'error') {
                return (
                  <div key={idx}>
                    <ErrorAlertCard text={block.text} label="Agent Error" />
                  </div>
                );
              }

              if (block.type === 'tool') {
                const colorClass =
                  block.tone === 'success'
                    ? 'text-emerald-800'
                    : block.tone === 'error'
                      ? 'text-rose-800'
                      : block.tone === 'accent'
                        ? 'text-violet-800'
                        : 'text-muted';
                return (
                  <div key={idx}>
                    <div className="inline-flex max-w-full items-start gap-2 rounded-xl border border-line bg-white px-3 py-1.5 text-[13px]">
                      <span className={`mt-0.5 shrink-0 font-mono text-xs ${colorClass}`}>
                        {block.marker}
                      </span>
                      <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] leading-snug text-body">
                        {block.text}
                      </p>
                    </div>
                    {attachedBlockImages && (
                      <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                    )}
                  </div>
                );
              }

              if (block.type === 'diff') {
                const diffText = block.lines.join('\n');
                const isCopied = copiedBlockIndex === idx;
                return (
                  <div key={idx}>
                    <div className="overflow-hidden rounded-xl border border-line bg-subtle">
                      <div className="flex items-center justify-between border-b border-line bg-subtle px-3 py-1.5">
                        <span className="font-mono text-[11px] font-medium text-muted">Diff</span>
                        <button
                          type="button"
                          onClick={() => void copyBlock(diffText, idx)}
                          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted hover:bg-zinc-100 hover:text-ink"
                        >
                          {isCopied ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-800" />
                              <span className="text-emerald-800">Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                      <div className="overflow-x-auto py-1.5 font-mono text-[12.5px] leading-relaxed">
                        {block.lines.map((line, lIdx) => {
                          const lineClass = diffLineClass(line);
                          return (
                            <div key={lIdx} className={`px-3 whitespace-pre ${lineClass}`}>
                              {line || ' '}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    {attachedBlockImages && (
                      <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                    )}
                  </div>
                );
              }

              if (block.type === 'code') {
                const backtickRuns = block.content.match(/`+/g);
                const maxTicks = backtickRuns
                  ? Math.max(...backtickRuns.map((r) => r.length))
                  : 0;
                const fence = '`'.repeat(Math.max(3, maxTicks + 1));
                const fencedMarkdown = `${fence}${block.lang ?? ''}\n${block.content}\n${fence}`;
                return (
                  <div key={idx} className="min-w-0">
                    <MarkdownContent content={fencedMarkdown} className="text-[1em]" />
                    {attachedBlockImages && (
                      <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                    )}
                  </div>
                );
              }

              const blockLineImages: DetectedImage[] = [];
              for (let lIdx = 0; lIdx < block.lines.length; lIdx++) {
                const imgs = lineImageMap.get(`${idx}:${lIdx}`);
                if (imgs) blockLineImages.push(...imgs);
              }
              const markdownText = block.lines.join('\n');
              if (!markdownText.trim() && blockLineImages.length === 0) {
                return null;
              }
              return (
                <div key={idx} className="min-w-0 px-0.5">
                  {markdownText.trim() && (isAiAgent
                    ? renderResponse(markdownText)
                    : <MarkdownContent content={markdownText} className="text-[1em]" />
                  )}
                  {blockLineImages.length > 0 && (
                    <ImageCardRow images={blockLineImages} onOpenImage={onOpenImage} />
                  )}
                </div>
              );
              })
            )}

            {trailingImages.length > 0 && (
              <div className="mt-1 rounded-2xl border border-line bg-white/90 p-3">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                    <ImageIcon className="h-3.5 w-3.5 text-emerald-800" />
                    <span>Generated Images</span>
                  </div>
                  <span className="rounded-md border border-line bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-muted">
                    {trailingImages.length}
                  </span>
                </div>
                <div
                  className={`grid gap-2.5 ${
                    trailingImages.length > 1
                      ? 'grid-cols-1 sm:grid-cols-2'
                      : 'max-w-lg grid-cols-1'
                  }`}
                >
                  {trailingImages.map((img) => (
                    <InlineImageCard key={img.id} image={img} onOpen={onOpenImage} />
                  ))}
                </div>
              </div>
            )}

            <div className="h-4 shrink-0" />
          </div>
        )}
      </div>

      {showJumpButton && (
        <button
          type="button"
          aria-label="Jump to latest"
          onClick={() => scrollToBottom(true)}
          className="absolute bottom-3 left-1/2 flex h-10 w-10 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-white text-ink shadow-sm"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
