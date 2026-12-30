import type { AgentStatus, PaneInfo, TabInfo } from '../types';

export function basenamePath(cwd?: string): string {
  if (!cwd) return '';
  const trimmed = cwd.replace(/[\\/]+$/, '');
  if (!trimmed) return cwd;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export type AgentBrand = string;

export interface AgentMeta {
  brand: AgentBrand;
  isAiAgent: boolean;
  label: string;
  displayName: string;
  badgeClass: string;
  dotClass: string;
  avatarClass: string;
  iconKind: 'sparkles' | 'terminal';
}

const GENERIC_SHELLS = new Set([
  'shell',
  'pwsh',
  'powershell',
  'windows powershell',
  'bash',
  'zsh',
  'sh',
  'cmd',
  'command prompt',
  'fish',
  'terminal',
]);

const AGENT_ALIASES: Record<string, string> = {
  'claude-code': 'claude',
  'claude code': 'claude',
  'codex-cli': 'codex',
  'codex cli': 'codex',
  'copilot-cli': 'copilot',
  'copilot cli': 'copilot',
  'github-copilot': 'copilot',
  'github copilot': 'copilot',
  'gemini-cli': 'gemini',
  'gemini cli': 'gemini',
  'open-code': 'opencode',
  'open code': 'opencode',
  'cursor-agent': 'cursor',
  'cursor agent': 'cursor',
  'kimi-cli': 'kimi',
  'kimi cli': 'kimi',
  'qwen-code': 'qwen',
  'qwen code': 'qwen',
  'grok-cli': 'grok',
  'grok cli': 'grok',
  'devin-cli': 'devin',
  'devin cli': 'devin',
  'kiro-cli': 'kiro',
  'kiro cli': 'kiro',
  'π': 'pi',
};

const AGENT_THEMES: Record<string, AgentMeta> = {
  claude: {
    brand: 'claude',
    isAiAgent: true,
    label: 'Claude',
    displayName: 'Claude Code',
    badgeClass: 'bg-violet-500/15 text-violet-800 border border-violet-500/25',
    dotClass: 'bg-violet-400',
    avatarClass: 'border-violet-500/35 bg-violet-500/15 text-violet-800',
    iconKind: 'sparkles',
  },
  codex: {
    brand: 'codex',
    isAiAgent: true,
    label: 'Codex',
    displayName: 'Codex CLI',
    badgeClass: 'bg-emerald-500/15 text-emerald-800 border border-emerald-500/25',
    dotClass: 'bg-emerald-400',
    avatarClass: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-800',
    iconKind: 'terminal',
  },
  copilot: {
    brand: 'copilot',
    isAiAgent: true,
    label: 'Copilot',
    displayName: 'Copilot CLI',
    badgeClass: 'bg-sky-500/15 text-sky-800 border border-sky-500/25',
    dotClass: 'bg-sky-400',
    avatarClass: 'border-sky-500/35 bg-sky-500/15 text-sky-800',
    iconKind: 'sparkles',
  },
  gemini: {
    brand: 'gemini',
    isAiAgent: true,
    label: 'Gemini',
    displayName: 'Gemini CLI',
    badgeClass: 'bg-blue-500/15 text-blue-800 border border-blue-500/25',
    dotClass: 'bg-blue-400',
    avatarClass: 'border-blue-500/35 bg-blue-500/15 text-blue-800',
    iconKind: 'sparkles',
  },
  opencode: {
    brand: 'opencode',
    isAiAgent: true,
    label: 'OpenCode',
    displayName: 'OpenCode',
    badgeClass: 'bg-amber-500/15 text-amber-800 border border-amber-500/25',
    dotClass: 'bg-amber-400',
    avatarClass: 'border-amber-500/35 bg-amber-500/15 text-amber-800',
    iconKind: 'terminal',
  },
  cursor: {
    brand: 'cursor',
    isAiAgent: true,
    label: 'Cursor',
    displayName: 'Cursor Agent',
    badgeClass: 'bg-cyan-500/15 text-cyan-800 border border-cyan-500/25',
    dotClass: 'bg-cyan-400',
    avatarClass: 'border-cyan-500/35 bg-cyan-500/15 text-cyan-800',
    iconKind: 'sparkles',
  },
  kimi: {
    brand: 'kimi',
    isAiAgent: true,
    label: 'Kimi',
    displayName: 'Kimi CLI',
    badgeClass: 'bg-indigo-500/15 text-indigo-800 border border-indigo-500/25',
    dotClass: 'bg-indigo-400',
    avatarClass: 'border-indigo-500/35 bg-indigo-500/15 text-indigo-800',
    iconKind: 'sparkles',
  },
  qwen: {
    brand: 'qwen',
    isAiAgent: true,
    label: 'Qwen',
    displayName: 'Qwen Code',
    badgeClass: 'bg-purple-500/15 text-purple-800 border border-purple-500/25',
    dotClass: 'bg-purple-400',
    avatarClass: 'border-purple-500/35 bg-purple-500/15 text-purple-800',
    iconKind: 'sparkles',
  },
  grok: {
    brand: 'grok',
    isAiAgent: true,
    label: 'Grok',
    displayName: 'Grok CLI',
    badgeClass: 'bg-orange-500/15 text-orange-800 border border-orange-500/25',
    dotClass: 'bg-orange-400',
    avatarClass: 'border-orange-500/35 bg-orange-500/15 text-orange-800',
    iconKind: 'sparkles',
  },
  devin: {
    brand: 'devin',
    isAiAgent: true,
    label: 'Devin',
    displayName: 'Devin CLI',
    badgeClass: 'bg-teal-500/15 text-teal-800 border border-teal-500/25',
    dotClass: 'bg-teal-400',
    avatarClass: 'border-teal-500/35 bg-teal-500/15 text-teal-800',
    iconKind: 'sparkles',
  },
  cline: {
    brand: 'cline',
    isAiAgent: true,
    label: 'Cline',
    displayName: 'Cline',
    badgeClass: 'bg-lime-500/15 text-lime-800 border border-lime-500/25',
    dotClass: 'bg-lime-400',
    avatarClass: 'border-lime-500/35 bg-lime-500/15 text-lime-800',
    iconKind: 'terminal',
  },
  droid: {
    brand: 'droid',
    isAiAgent: true,
    label: 'Droid',
    displayName: 'Droid',
    badgeClass: 'bg-rose-500/15 text-rose-800 border border-rose-500/25',
    dotClass: 'bg-rose-400',
    avatarClass: 'border-rose-500/35 bg-rose-500/15 text-rose-800',
    iconKind: 'terminal',
  },
  amp: {
    brand: 'amp',
    isAiAgent: true,
    label: 'Amp',
    displayName: 'Amp',
    badgeClass: 'bg-fuchsia-500/15 text-fuchsia-800 border border-fuchsia-500/25',
    dotClass: 'bg-fuchsia-400',
    avatarClass: 'border-fuchsia-500/35 bg-fuchsia-500/15 text-fuchsia-800',
    iconKind: 'sparkles',
  },
  kiro: {
    brand: 'kiro',
    isAiAgent: true,
    label: 'Kiro',
    displayName: 'Kiro CLI',
    badgeClass: 'bg-pink-500/15 text-pink-800 border border-pink-500/25',
    dotClass: 'bg-pink-400',
    avatarClass: 'border-pink-500/35 bg-pink-500/15 text-pink-800',
    iconKind: 'sparkles',
  },
  pi: {
    brand: 'pi',
    isAiAgent: true,
    label: 'Pi',
    displayName: 'Pi',
    badgeClass: 'bg-yellow-500/15 text-yellow-800 border border-yellow-500/25',
    dotClass: 'bg-yellow-400',
    avatarClass: 'border-yellow-500/35 bg-yellow-500/15 text-yellow-800',
    iconKind: 'terminal',
  },
  shell: {
    brand: 'shell',
    isAiAgent: false,
    label: 'Shell',
    displayName: 'Shell',
    badgeClass: 'bg-zinc-200/90 text-muted border border-line',
    dotClass: 'bg-zinc-400',
    avatarClass: 'border-line bg-zinc-200 text-body',
    iconKind: 'terminal',
  },
};

type AgentPalette = Pick<
  AgentMeta,
  'badgeClass' | 'dotClass' | 'avatarClass'
>;

const FALLBACK_AGENT_PALETTES: readonly AgentPalette[] = [
  {
    badgeClass: 'bg-indigo-500/15 text-indigo-800 border border-indigo-500/25',
    dotClass: 'bg-indigo-400',
    avatarClass: 'border-indigo-500/35 bg-indigo-500/15 text-indigo-800',
  },
  {
    badgeClass: 'bg-teal-500/15 text-teal-800 border border-teal-500/25',
    dotClass: 'bg-teal-400',
    avatarClass: 'border-teal-500/35 bg-teal-500/15 text-teal-800',
  },
  {
    badgeClass: 'bg-amber-500/15 text-amber-800 border border-amber-500/25',
    dotClass: 'bg-amber-400',
    avatarClass: 'border-amber-500/35 bg-amber-500/15 text-amber-800',
  },
  {
    badgeClass: 'bg-fuchsia-500/15 text-fuchsia-800 border border-fuchsia-500/25',
    dotClass: 'bg-fuchsia-400',
    avatarClass: 'border-fuchsia-500/35 bg-fuchsia-500/15 text-fuchsia-800',
  },
  {
    badgeClass: 'bg-cyan-500/15 text-cyan-800 border border-cyan-500/25',
    dotClass: 'bg-cyan-400',
    avatarClass: 'border-cyan-500/35 bg-cyan-500/15 text-cyan-800',
  },
  {
    badgeClass: 'bg-rose-500/15 text-rose-800 border border-rose-500/25',
    dotClass: 'bg-rose-400',
    avatarClass: 'border-rose-500/35 bg-rose-500/15 text-rose-800',
  },
];

const EXTRA_KNOWN_AGENT_IDS = ['kilo', 'hermes', 'qodercli', 'letta'] as const;

const KNOWN_AGENT_KEYS = [
  ...Object.keys(AGENT_THEMES).filter((k) => k !== 'shell'),
  ...EXTRA_KNOWN_AGENT_IDS,
];

const KNOWN_AI_AGENT_IDS = new Set<string>(KNOWN_AGENT_KEYS);

const GEMINI_TITLE_RE = /^[◇✦]\s*(?:Ready|Working|Thinking)\b/i;
const PI_TITLE_RE = /^π(?:\s|$|-)/;

const KNOWN_AGENT_MATCHERS: readonly { brand: string; re: RegExp }[] = [
  ...Object.entries(AGENT_ALIASES).map(([alias, brand]) => ({
    brand,
    re: new RegExp(`(?:^|[\\s\\-_:./|])${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s\\-_:./|])`, 'i'),
  })),
  ...KNOWN_AGENT_KEYS.map((brand) => ({
    brand,
    re: new RegExp(`(?:^|[\\s\\-_:./|])${brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s\\-_:./|])`, 'i'),
  })),
];

function hashAgentId(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function normalizeAgentId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (!cleaned) return '';
  if (AGENT_ALIASES[cleaned]) return AGENT_ALIASES[cleaned];
  if (AGENT_THEMES[cleaned]) return cleaned;
  if (/\s/.test(cleaned)) {
    const inferred = inferAgentBrandFromText(cleaned);
    if (inferred) return inferred;
  }
  return cleaned;
}

function formatAgentName(id: string): string {
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function isKnownAiAgentId(id?: string | null): boolean {
  if (!id) return false;
  const normalized = normalizeAgentId(id);
  return Boolean(normalized && KNOWN_AI_AGENT_IDS.has(normalized));
}

export function inferAgentBrandFromText(text?: string | null): AgentBrand | null {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;
  if (GEMINI_TITLE_RE.test(trimmed)) return 'gemini';
  if (PI_TITLE_RE.test(trimmed)) return 'pi';
  for (const matcher of KNOWN_AGENT_MATCHERS) {
    if (matcher.re.test(trimmed)) return matcher.brand;
  }
  return null;
}

export function getAgentTheme(agentId: string): AgentMeta {
  const normalized = normalizeAgentId(agentId || '');
  if (!normalized || GENERIC_SHELLS.has(normalized)) {
    return AGENT_THEMES.shell;
  }
  const curated = AGENT_THEMES[normalized];
  if (curated) {
    return curated;
  }
  const palette = FALLBACK_AGENT_PALETTES[hashAgentId(normalized) % FALLBACK_AGENT_PALETTES.length];
  const display = formatAgentName(normalized) || normalized;
  return {
    brand: normalized,
    isAiAgent: true,
    label: display,
    displayName: display,
    ...palette,
    iconKind: 'sparkles',
  };
}

export function getAgentMeta(
  pane: Pick<PaneInfo, 'agent' | 'display_agent' | 'terminal_title_stripped' | 'agent_session'>,
  tab?: Pick<TabInfo, 'label'> | null
): AgentMeta {
  const raw = (pane.display_agent || pane.agent || pane.agent_session?.agent || '').trim();
  if (raw) {
    const normalized = normalizeAgentId(raw);
    if (normalized && !GENERIC_SHELLS.has(normalized)) {
      return getAgentTheme(normalized);
    }
    if (GENERIC_SHELLS.has(normalized)) {
      return AGENT_THEMES.shell;
    }
  }

  const inferredFromTitle = inferAgentBrandFromText(pane.terminal_title_stripped);
  if (inferredFromTitle) {
    return getAgentTheme(inferredFromTitle);
  }

  const inferredFromTab = inferAgentBrandFromText(tab?.label);
  if (inferredFromTab) {
    return getAgentTheme(inferredFromTab);
  }

  return AGENT_THEMES.shell;
}

export interface StatusMeta {
  status: AgentStatus;
  label: string;
  shortLabel: string;
  dotClass: string;
  pulse: boolean;
}

export function getStatusMeta({ agent_status: status, backgroundTasks }: PaneInfo): StatusMeta {
  if (backgroundTasks && status !== 'blocked') status = 'working';
  switch (status) {
    case 'blocked':
      return {
        status: 'blocked',
        label: 'Needs input',
        shortLabel: 'Input',
        dotClass: 'bg-amber-400',
        pulse: true,
      };
    case 'working':
      return {
        status: 'working',
        label: 'Working',
        shortLabel: 'Working',
        dotClass: 'bg-emerald-400',
        pulse: true,
      };
    case 'done':
      return {
        status: 'done',
        label: 'Done',
        shortLabel: 'Done',
        dotClass: 'bg-emerald-400',
        pulse: false,
      };
    case 'idle':
      return {
        status: 'idle',
        label: 'Idle',
        shortLabel: 'Idle',
        dotClass: 'bg-zinc-500',
        pulse: false,
      };
    default:
      return {
        status: 'unknown',
        label: 'Ready',
        shortLabel: 'Ready',
        dotClass: 'bg-zinc-600',
        pulse: false,
      };
  }
}

const GENERIC_TITLES = new Set([
  'claude',
  'claude code',
  'codex',
  'codex cli',
  'copilot',
  'copilot cli',
  'github copilot',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'windows powershell',
  'cmd',
  'cmd.exe',
  'command prompt',
  'bash',
  'zsh',
  'sh',
  'fish',
  'terminal',
  'shell',
]);

function isGenericTitle(raw: string, agent?: string): boolean {
  const normalized = raw.trim().toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!normalized) return true;
  if (GENERIC_TITLES.has(normalized)) return true;
  if (AGENT_THEMES[normalized] || AGENT_ALIASES[normalized]) return true;
  if (agent && normalized === agent.trim().toLowerCase()) return true;
  return false;
}

export interface PaneDisplayInfo {
  title: string;
  subtitle: string | null;
  tabLabel: string | null;
}

export function getPaneDisplayInfo(pane: PaneInfo, tab?: TabInfo): PaneDisplayInfo {
  const tabLabel = tab?.label?.trim() || null;
  const rawTermTitle = (pane.terminal_title_stripped?.trim() || pane.terminal_title?.trim() || '')
    .replace(/^[✳◐●○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/, '')
    .trim();
  const specificTermTitle =
    rawTermTitle && !isGenericTitle(rawTermTitle, pane.display_agent || pane.agent)
      ? rawTermTitle
      : null;
  const folder = basenamePath(pane.cwd);

  if (tabLabel && /^\d+$/.test(tabLabel) && pane.agent === 'claude') {
    return { title: specificTermTitle || 'Claude Code', subtitle: null, tabLabel };
  }
  if (tabLabel) {
    const subtitle =
      specificTermTitle && specificTermTitle.toLowerCase() !== tabLabel.toLowerCase()
        ? specificTermTitle
        : null;
    return { title: tabLabel, subtitle, tabLabel };
  }

  if (specificTermTitle) {
    return { title: specificTermTitle, subtitle: null, tabLabel: null };
  }

  if (folder) {
    return { title: folder, subtitle: rawTermTitle || null, tabLabel: null };
  }

  return {
    title: rawTermTitle || `Pane ${pane.pane_id.slice(0, 6)}`,
    subtitle: null,
    tabLabel: null,
  };
}

export function getPaneTitle(pane: PaneInfo, tab?: TabInfo): string {
  return getPaneDisplayInfo(pane, tab).title;
}

/**
 * Session search shared by the session list and quick switcher.
 * `q` must already be normalized (trimmed + lowercased) once per list.
 */
export function paneMatchesQuery(
  pane: PaneInfo,
  q: string,
  tab?: TabInfo,
  workspaceLabel?: string,
  preview?: string
): boolean {
  if (!q) return true;
  return [
    getPaneTitle(pane, tab),
    basenamePath(pane.cwd),
    pane.display_agent || pane.agent || '',
    getAgentMeta(pane, tab).label,
    preview || '',
    workspaceLabel || '',
  ].some((field) => field.toLowerCase().includes(q));
}

export const KEY_TO_ANSI: Record<string, string> = {
  Escape: '\x1b',
  Tab: '\t',
  'Shift+Tab': '\x1b[Z',
  'Shift+Left': '\x1b[1;2D',
  'Shift+Right': '\x1b[1;2C',
  'Ctrl+C': '\x03',
  'Ctrl+D': '\x04',
  'Ctrl+Z': '\x1a',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Right: '\x1b[C',
  Left: '\x1b[D',
  Enter: '\r',
  Backspace: '\x7f',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  y: 'y',
  n: 'n',
  '1': '1',
  '2': '2',
  '3': '3',
};

export function formatRelativeTime(ts?: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 3) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}
