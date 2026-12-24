import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandHintItem } from './types.js';

interface BuiltinCommandDef {
  name: string;
  description: string;
  argsHint?: string;
  interactive?: boolean;
}

const BUILTIN_SLASH_COMMANDS: Record<string, BuiltinCommandDef[]> = {
  // Claude Code 2.1.319: the SDK's initialize response omits terminal-only commands.
  claude: [
    { name: 'btw', description: 'Ask a side question', argsHint: '[question]' },
    { name: 'model', description: 'Switch Claude model', argsHint: '[model]', interactive: true },
    { name: 'compact', description: 'Compact conversation context', argsHint: '[focus]' },
    { name: 'clear', description: 'Clear conversation history' },
    { name: 'status', description: 'Show session, account & version status', interactive: true },
    { name: 'cost', description: 'Show token usage and session cost' },
    { name: 'context', description: 'Visualize current context usage' },
    { name: 'resume', description: 'Resume a previous conversation', interactive: true },
    { name: 'plan', description: 'Enter or toggle plan mode' },
    { name: 'fast', description: 'Toggle fast output mode' },
    { name: 'review', description: 'Review current diff or PR', argsHint: '[target]' },
    { name: 'mcp', description: 'Inspect & manage MCP servers', interactive: true },
    { name: 'memory', description: 'View or edit CLAUDE.md memory', interactive: true },
    { name: 'permissions', description: 'Manage tool permissions', interactive: true },
    { name: 'config', description: 'Open Claude Code settings', interactive: true },
    { name: 'login', description: 'Sign in or switch account', interactive: true },
    { name: 'init', description: 'Initialize CLAUDE.md in this repo' },
    { name: 'doctor', description: 'Diagnose installation & environment' },
    { name: 'help', description: 'Show available commands & shortcuts', interactive: true },
    { name: 'goal', description: 'Work until a condition is met or clear the goal', argsHint: '[condition|clear]' },
    { name: 'effort', description: 'Set reasoning effort', argsHint: '[level]' },
    { name: 'usage', description: 'View account usage and limits', interactive: true },
    { name: 'skills', description: 'Browse available skills', interactive: true },
    { name: 'reload-skills', description: 'Reload skills and custom commands' },
    { name: 'agents', description: 'Manage subagents', interactive: true },
    { name: 'tasks', description: 'View background tasks', interactive: true },
    { name: 'hooks', description: 'Inspect configured hooks', interactive: true },
    { name: 'plugin', description: 'Manage plugins', interactive: true },
    { name: 'reload-plugins', description: 'Reload installed plugins' },
    { name: 'add-dir', description: 'Add a working directory', argsHint: '[directory]' },
    { name: 'diff', description: 'Inspect changes in the current session', interactive: true },
    { name: 'rewind', description: 'Restore a conversation or code checkpoint', interactive: true },
    { name: 'branch', description: 'Branch the conversation', argsHint: '[name]' },
    { name: 'rename', description: 'Rename this session', argsHint: '[name]' },
    { name: 'color', description: 'Set the session color', argsHint: '[color]' },
    { name: 'theme', description: 'Choose a terminal theme', interactive: true },
    { name: 'output-style', description: 'Choose a response style', argsHint: '[style]' },
    { name: 'copy', description: 'Copy the last response' },
    { name: 'export', description: 'Export this conversation', argsHint: '[file]' },
    { name: 'recap', description: 'Summarize recent work' },
    { name: 'insights', description: 'Analyze your Claude Code sessions' },
    { name: 'autocompact', description: 'Configure automatic compaction', argsHint: '[auto|tokens]' },
    { name: 'focus', description: 'Toggle focus mode', argsHint: '[on|off]' },
    { name: 'loop', description: 'Repeat a prompt at an interval', argsHint: '[interval] [prompt]' },
    { name: 'debug', description: 'Diagnose a session issue', argsHint: '[issue]' },
    { name: 'code-review', description: 'Review code changes', argsHint: '[target]' },
    { name: 'security-review', description: 'Review pending changes for security issues' },
    { name: 'simplify', description: 'Simplify changed code', argsHint: '[target]' },
    { name: 'batch', description: 'Run a change across worktrees', argsHint: '<instruction>' },
    { name: 'verify', description: 'Verify changes in the project' },
    { name: 'run', description: 'Run the project' },
    { name: 'update-config', description: 'Update Claude Code settings' },
    { name: 'claude-api', description: 'Work with the Claude API' },
  ],
  // Built-ins from Codex CLI 0.174.0. Availability varies by release and feature flags.
  codex: [
    { name: 'btw', description: 'Ask a side question', argsHint: '[question]' },
    { name: 'goal', description: 'Set or view the current goal', argsHint: '[objective]' },
    { name: 'side', description: 'Start a side conversation', argsHint: '[message]' },
    { name: 'model', description: 'Choose a model and reasoning effort', interactive: true },
    { name: 'permissions', description: 'Choose what Codex is allowed to do', interactive: true },
    { name: 'compact', description: 'Summarize conversation history' },
    { name: 'resume', description: 'Resume a saved chat', interactive: true },
    { name: 'fork', description: 'Fork the current conversation', interactive: true },
    { name: 'review', description: 'Review changes', argsHint: '[instructions]' },
    { name: 'diff', description: 'Show changes including untracked files' },
    { name: 'status', description: 'Show session configuration and usage' },
    { name: 'plan', description: 'Switch to plan mode', argsHint: '[task]' },
    { name: 'new', description: 'Start a new chat' },
    { name: 'clear', description: 'Clear the terminal and start a new chat' },
    { name: 'mcp', description: 'List or manage MCP tools', argsHint: '[verbose or login]' },
    { name: 'presets', description: 'Run or save reusable prompts and commands', interactive: true },
    { name: 'ide', description: 'Include editor context', interactive: true },
    { name: 'keymap', description: 'Remap terminal shortcuts', interactive: true },
    { name: 'vim', description: 'Toggle Vim input mode' },
    { name: 'experimental', description: 'Manage experimental features', interactive: true },
    { name: 'approve', description: 'Approve one retry of a recent review' },
    { name: 'memories', description: 'Manage memory settings', interactive: true },
    { name: 'skills', description: 'Browse skills', interactive: true },
    { name: 'import', description: 'Import setup and previous work', interactive: true },
    { name: 'hooks', description: 'Manage lifecycle hooks', interactive: true },
    { name: 'rename', description: 'Rename the current session', argsHint: '[name]' },
    { name: 'archive', description: 'Archive this session' },
    { name: 'delete', description: 'Permanently delete this session' },
    { name: 'worktree', description: 'Start or continue in a worktree', interactive: true },
    { name: 'app', description: 'Continue in the desktop app' },
    { name: 'init', description: 'Create an AGENTS.md file' },
    { name: 'config', description: 'Configure Codex preferences', interactive: true },
    { name: 'recap', description: 'Summarize the current conversation' },
    { name: 'voice', description: 'Start or stop voice mode', argsHint: '[settings]' },
    { name: 'agents', description: 'Open the agent command center', interactive: true },
    { name: 'copy', description: 'Copy all or part of the last response' },
    { name: 'export', description: 'Export the conversation as Markdown' },
    { name: 'raw', description: 'Toggle raw scrollback for copying' },
    { name: 'tui', description: 'Choose a terminal mode for next launch', interactive: true },
    { name: 'mention', description: 'Mention a file', argsHint: '[path]' },
    { name: 'daemon', description: 'Manage the local background server', interactive: true },
    { name: 'rc', description: 'Manage remote control', interactive: true },
    { name: 'warnings', description: 'View warnings and diagnostics', interactive: true },
    { name: 'cd', description: 'Change working directory', argsHint: '[directory]' },
    { name: 'pwd', description: 'Show working directory' },
    { name: 'title', description: 'Configure the terminal title', interactive: true },
    { name: 'statusline', description: 'Configure the status line', interactive: true },
    { name: 'theme', description: 'Choose a syntax theme', interactive: true },
    { name: 'pets', description: 'Choose or hide the terminal pet', interactive: true },
    { name: 'plugins', description: 'Browse plugins', interactive: true },
    { name: 'feedback', description: 'Send feedback', interactive: true },
    { name: 'ps', description: 'List background processes' },
    { name: 'stop', description: 'Stop background processes' },
    { name: 'subagents', description: 'Inspect subagents', interactive: true },
    { name: 'logout', description: 'Sign out of Codex' },
    { name: 'exit', description: 'Exit Codex' },
    // Compatibility with earlier CLIs.
    { name: 'approvals', description: 'Configure approval mode', interactive: true },
    { name: 'fast', description: 'Toggle fast mode' },
    { name: 'help', description: 'Show available commands' },
  ],
  copilot: [
    { name: 'model', description: 'Switch Copilot model', argsHint: '[model]', interactive: true },
    { name: 'help', description: 'Show Copilot CLI commands', interactive: true },
    { name: 'clear', description: 'Clear conversation history' },
    { name: 'compact', description: 'Compact conversation context' },
    { name: 'context', description: 'Show context window breakdown' },
    { name: 'usage', description: 'Show session token & premium usage' },
    { name: 'mcp', description: 'Manage MCP servers', interactive: true },
    { name: 'diff', description: 'Review local git changes' },
    { name: 'review', description: 'Run code review on changes' },
    { name: 'session', description: 'Show current session info' },
    { name: 'cwd', description: 'Change working directory', argsHint: '<path>' },
    { name: 'add-dir', description: 'Add directory to allowed paths', argsHint: '<path>' },
    { name: 'login', description: 'Sign in to GitHub Copilot', interactive: true },
    { name: 'logout', description: 'Sign out of GitHub Copilot' },
  ],
  gemini: [
    { name: 'model', description: 'Switch Gemini model', interactive: true },
    { name: 'help', description: 'Show Gemini CLI commands', interactive: true },
    { name: 'clear', description: 'Clear screen and conversation' },
    { name: 'compress', description: 'Compress chat history to save context' },
    { name: 'chat', description: 'Save or resume chat checkpoints', argsHint: '<save|resume|list>' },
    { name: 'memory', description: 'Inspect or refresh GEMINI.md memory', argsHint: '<show|refresh>' },
    { name: 'mcp', description: 'List configured MCP servers & tools' },
    { name: 'stats', description: 'Show session token & latency stats' },
    { name: 'tools', description: 'List available Gemini CLI tools' },
    { name: 'settings', description: 'Open Gemini CLI settings', interactive: true },
    { name: 'auth', description: 'Switch authentication method', interactive: true },
    { name: 'theme', description: 'Change TUI color theme', interactive: true },
    { name: 'about', description: 'Show Gemini CLI version info' },
  ],
  pi: [
    { name: 'model', description: 'Switch provider & model', argsHint: '[search]', interactive: true },
    { name: 'login', description: 'Log into an AI provider (OAuth/API key)', interactive: true },
    { name: 'logout', description: 'Remove saved provider credentials', interactive: true },
    { name: 'hotkeys', description: 'Show keyboard shortcuts & slash commands' },
    { name: 'help', description: 'Show Pi help & available commands' },
    { name: 'new', description: 'Start a new Pi session' },
    { name: 'resume', description: 'Resume a previous Pi session', interactive: true },
    { name: 'compact', description: 'Compact conversation history', argsHint: '[instructions]' },
    { name: 'tree', description: 'Browse & branch session tree', interactive: true },
    { name: 'fork', description: 'Fork session from an earlier turn', interactive: true },
    { name: 'settings', description: 'Open Pi settings', interactive: true },
    { name: 'scoped-models', description: 'Choose models for Ctrl+P cycling', interactive: true },
    { name: 'name', description: 'Set display name for this session', argsHint: '<name>' },
    { name: 'export', description: 'Export session to HTML', argsHint: '[path]' },
    { name: 'reload', description: 'Reload skills, extensions & prompts' },
    { name: 'quit', description: 'Exit Pi' },
  ],
  opencode: [
    { name: 'models', description: 'Switch AI model', interactive: true },
    { name: 'model', description: 'Switch AI model', interactive: true },
    { name: 'connect', description: 'Add or configure an AI provider', interactive: true },
    { name: 'help', description: 'Show OpenCode help dialog', interactive: true },
    { name: 'new', description: 'Start a new session' },
    { name: 'sessions', description: 'Switch between saved sessions', interactive: true },
    { name: 'compact', description: 'Compact session context' },
    { name: 'undo', description: 'Undo last assistant changes' },
    { name: 'redo', description: 'Redo undone changes' },
    { name: 'init', description: 'Generate AGENTS.md for this project' },
    { name: 'share', description: 'Share current session link' },
    { name: 'themes', description: 'Change TUI color theme', interactive: true },
    { name: 'status', description: 'Show provider & MCP status', interactive: true },
    { name: 'exit', description: 'Exit OpenCode' },
  ],
};

const DEFAULT_SLASH_COMMANDS: BuiltinCommandDef[] = [
  { name: 'model', description: 'Switch AI model', interactive: true },
  { name: 'help', description: 'Show available commands', interactive: true },
  { name: 'status', description: 'Show session status' },
  { name: 'compact', description: 'Compact conversation context' },
  { name: 'clear', description: 'Clear conversation history' },
  { name: 'new', description: 'Start a new session' },
  { name: 'login', description: 'Sign in to provider', interactive: true },
];

interface DiscoveredSkill {
  name: string;
  description: string;
  source: 'skill' | 'custom';
}

interface CacheEntry {
  ts: number;
  items: CommandHintItem[];
}

const CATALOG_CACHE_TTL_MS = 60_000;
const MAX_SCANNED_ITEMS = 160;
const catalogCache = new Map<string, CacheEntry>();

export function clearCommandCatalogCache(): void {
  catalogCache.clear();
}

export function parseSkillFrontmatter(raw: string): { name?: string; description?: string; hidden?: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return {};
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) return {};
  const block = normalized.slice(4, endIdx);
  const lines = block.split('\n');

  let name: string | undefined;
  let description: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^(name|description)\s*:\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    let val = match[2].trim();

    // Support YAML folded/literal block scalars (> or |)
    if (val === '>' || val === '|' || val === '>-' || val === '|-') {
      const folded: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        i += 1;
        folded.push(lines[i].trim());
      }
      val = folded.join(' ').trim();
    } else if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).trim();
    }

    if (key === 'name' && val) {
      name = val;
    } else if (key === 'description' && val) {
      description = val;
    }
  }

  return { name, description, hidden: /^user-invocable:[ \t]*false\b/im.test(block) };
}

function shortenDescription(desc: string | undefined, fallback: string): string {
  const clean = (desc ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 110 ? `${clean.slice(0, 109)}…` : clean;
}

async function readHeadSafe(filePath: string, maxBytes = 2048): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const SCAN_CONCURRENCY = 16;

async function scanSkillsDirectory(
  dirPath: string,
  seen: Map<string, DiscoveredSkill>,
  claude = false,
): Promise<void> {
  if (seen.size >= MAX_SCANNED_ITEMS) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  const dirs = entries.filter(
    (entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()),
  );

  for (let offset = 0; offset < dirs.length && seen.size < MAX_SCANNED_ITEMS; offset += SCAN_CONCURRENCY) {
    const batch = dirs.slice(offset, offset + SCAN_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (entry) => {
        const head = await readHeadSafe(path.join(dirPath, entry.name, 'SKILL.md'));
        return { entry, head };
      }),
    );

    for (const { entry, head } of results) {
      if (seen.size >= MAX_SCANNED_ITEMS) break;
      if (head === null) continue;
      const meta = parseSkillFrontmatter(head);
      if (claude && meta.hidden) continue;
      const rawName = (meta.name || entry.name).trim();
      if (!rawName || /\s/.test(rawName)) continue;
      const key = rawName.toLowerCase();
      if (seen.has(key)) continue;

      seen.set(key, {
        name: rawName,
        description: shortenDescription(meta.description, 'Local skill'),
        source: 'skill',
      });
    }
  }
}

async function scanMarkdownCommandsDirectory(
  dirPath: string,
  seen: Map<string, DiscoveredSkill>,
  prefix = '',
): Promise<void> {
  if (seen.size >= MAX_SCANNED_ITEMS) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  const files = entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'),
  );

  for (let offset = 0; offset < files.length && seen.size < MAX_SCANNED_ITEMS; offset += SCAN_CONCURRENCY) {
    const batch = files.slice(offset, offset + SCAN_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (entry) => {
        const cmdName = prefix + entry.name.slice(0, -3).trim();
        if (!cmdName || /\s/.test(cmdName) || seen.has(cmdName.toLowerCase())) {
          return null;
        }
        const head = await readHeadSafe(path.join(dirPath, entry.name));
        return { cmdName, head };
      }),
    );

    for (const item of results) {
      if (!item || seen.size >= MAX_SCANNED_ITEMS) continue;
      const key = item.cmdName.toLowerCase();
      if (seen.has(key)) continue;

      const meta = item.head ? parseSkillFrontmatter(item.head) : {};
      if (meta.hidden) continue;
      let desc = meta.description;
      if (!desc && item.head) {
        const firstLine = item.head
          .replace(/^---[\s\S]*?---\s*/, '')
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, '').trim())
          .find(Boolean);
        desc = firstLine;
      }

      seen.set(key, {
        name: item.cmdName,
        description: shortenDescription(desc, 'Custom command'),
        source: 'custom',
      });
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      await scanMarkdownCommandsDirectory(path.join(dirPath, entry.name), seen, prefix + entry.name + ':');
    }
  }
}

export interface DiscoverCommandsOptions {
  agent?: string;
  cwd?: string;
  includeLocalSkills?: boolean;
  homeDir?: string;
}

function normalizeAgentKey(agent?: string): string {
  const raw = (agent ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('claude')) return 'claude';
  if (raw.includes('codex')) return 'codex';
  if (raw.includes('copilot')) return 'copilot';
  if (raw.includes('gemini')) return 'gemini';
  if (raw === 'pi' || raw === 'π') return 'pi';
  if (raw.includes('opencode') || raw.includes('open-code')) return 'opencode';
  return raw;
}

export async function discoverAgentCommands(
  options: DiscoverCommandsOptions = {},
): Promise<CommandHintItem[]> {
  const agentKey = normalizeAgentKey(options.agent);
  const cwd = (options.cwd ?? '').trim();
  const includeLocalSkills = options.includeLocalSkills ?? true;
  const homeDir = options.homeDir ?? os.homedir();
  const cacheKey = `${agentKey}::${cwd}::${includeLocalSkills ? homeDir : 'remote'}`;

  const cached = catalogCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CATALOG_CACHE_TTL_MS) {
    return cached.items;
  }

  const builtins = BUILTIN_SLASH_COMMANDS[agentKey] ?? DEFAULT_SLASH_COMMANDS;
  const slashSeen = new Set<string>();
  const items: CommandHintItem[] = [];

  for (const def of builtins) {
    const key = def.name.toLowerCase();
    if (slashSeen.has(key)) continue;
    slashSeen.add(key);
    items.push({
      trigger: '/',
      name: def.name,
      command: `/${def.name}`,
      description: def.description,
      ...(def.argsHint ? { argsHint: def.argsHint } : {}),
      source: 'builtin',
      ...(def.interactive ? { interactive: true } : {}),
    });
  }

  if (includeLocalSkills) {
    const discovered = new Map<string, DiscoveredSkill>();

    const claude = agentKey === 'claude';
    const codex = agentKey === 'codex';
    const projectDirs = cwd ? [cwd] : [];
    if (cwd && (claude || codex) && path.isAbsolute(cwd)) {
      // Include parent skills only inside the same repository.
      const parents: string[] = [];
      for (let dir = cwd; ; dir = path.dirname(dir)) {
        if (await fs.promises.stat(path.join(dir, '.git')).catch(() => null)) {
          projectDirs.push(...parents);
          break;
        }
        if (dir === path.dirname(dir)) break;
        parents.push(path.dirname(dir));
      }
    }
    // Claude resolves personal skills before project skills. Other agents keep
    // the project-first order, with the closest directory winning.
    const roots = claude ? [homeDir, ...projectDirs] : [...projectDirs, homeDir];
    for (const root of new Set(roots)) {
      if (!codex) {
        const config = root === homeDir && !options.homeDir && process.env.CLAUDE_CONFIG_DIR
          ? process.env.CLAUDE_CONFIG_DIR : path.join(root, '.claude');
        await scanSkillsDirectory(path.join(config, 'skills'), discovered, claude);
        await scanMarkdownCommandsDirectory(path.join(config, 'commands'), discovered);
      }
      if (!claude) {
        await scanSkillsDirectory(path.join(root, '.agents', 'skills'), discovered);
        if (!codex || root === homeDir) {
          const config = root === homeDir && !options.homeDir && process.env.CODEX_HOME
            ? process.env.CODEX_HOME : path.join(root, '.codex');
          await scanSkillsDirectory(path.join(config, 'skills'), discovered);
        }
      }
    }

    const sortedSkills = Array.from(discovered.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    // Codex mentions skills with $, while Claude invokes them as slash commands.
    for (const skill of sortedSkills) {
      const key = skill.name.toLowerCase();
      if (!codex) {
        const command = { ...skill, trigger: '/' as const, command: `/${skill.name}` };
        if (!slashSeen.has(key)) {
          items.push(command);
        } else if (claude) {
          // A personal or project skill can replace a Claude built-in.
          const index = items.findIndex(item => item.name.toLowerCase() === key);
          items[index] = command;
        }
      }
      if (!claude) {
        items.push({ ...skill, trigger: '$', command: `$${skill.name}` });
      }
    }
  }

  catalogCache.set(cacheKey, { ts: Date.now(), items });
  return items;
}
