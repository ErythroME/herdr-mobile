import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowUp,
  Check,
  ChevronDown,
  Clock,
  CornerDownLeft,
  Cpu,
  Keyboard,
  Loader2,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import { useDesktopControls } from '../hooks/useDesktopControls';
import { api, ApiError } from '../api';
import type { ChatMessage, ChatTranscript, ChatSettings, CommandHintItem, PaneInfo, TabInfo, ViewMode } from '../types';
import { getAgentMeta, KEY_TO_ANSI, type AgentBrand } from '../utils/format';
import { formatModelEffort, modelPickerCommand } from '../utils/agentSettings';

export interface MobileComposerHandle {
  focusInput: () => void;
  /** Forget a pane's draft, e.g. after it was explicitly closed (its ID may be reused). */
  discardDraft: (machineId: string, paneId: string, terminalId?: string) => void;
}

interface UploadedAttachment {
  id: string;
  name: string;
  path: string;
  url: string;
  previewUrl: string;
  size: number;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image file'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

function getUploadFileName(file: File): string {
  const trimmed = file.name?.trim();
  if (trimmed) return trimmed;
  const subtype = file.type.split('/')[1]?.split('+')[0] || 'png';
  const ext = subtype === 'jpeg' ? 'jpg' : subtype;
  return `screenshot-${Date.now()}.${ext}`;
}

function messageKey(message: ChatMessage) {
  return JSON.stringify([message.id, message.timestamp]);
}

interface Draft {
  text: string;
  attachments: UploadedAttachment[];
  uploadingCount: number;
  uploadError: string | null;
  sendError?: string;
  receipt?: { prompt: string; session?: string; after?: string; sentAt: number };
  sending: boolean;
}

type DraftUpdate = (fn: (d: Draft) => Draft, onlyIfPresent?: boolean) => void;

const EMPTY_DRAFT: Draft = {
  text: '',
  attachments: [],
  uploadingCount: 0,
  uploadError: null,
  sending: false,
};

/** Raw TUI drafts use `paneId === null` (one per machine). */
function draftKeyOf(machine: string, paneId: string | null, terminalId?: string | null, sideId?: string): string {
  const scope = [machine, paneId, paneId === null ? null : (terminalId ?? null)];
  if (paneId && sideId) scope.push(sideId);
  return JSON.stringify(scope);
}

const DRAFT_PREFIX = 'herdr-draft-v1:';

function readDrafts() {
  const drafts = new Map<string, Draft>();
  try {
    for (const item of Object.keys(localStorage)) {
      if (!item.startsWith(DRAFT_PREFIX)) continue;
      const key = item.slice(DRAFT_PREFIX.length);
      try {
        const scope = JSON.parse(key);
        if (!Array.isArray(scope) || !scope[1]) continue;
        const { text, attachments } = JSON.parse(localStorage.getItem(item) ?? 'null');
        if (typeof text !== 'string' || !Array.isArray(attachments)) continue;
        drafts.set(key, {
          ...EMPTY_DRAFT,
          text,
          attachments: attachments.map((file: UploadedAttachment) => ({ ...file, previewUrl: file.url })),
        });
      } catch { /* Skip an invalid record without losing the rest. */ }
    }
  } catch { /* Storage can be disabled in a private window. */ }
  return drafts;
}

function isEmptyDraft(d: Draft): boolean {
  return (
    !d.text && d.attachments.length === 0 && d.uploadingCount === 0 && !d.uploadError && !d.sending && !d.receipt
  );
}

interface MobileComposerProps {
  pane: PaneInfo | null;
  openingPaneId?: string;
  panes: PaneInfo[] | undefined;
  tab?: TabInfo | null;
  machineId?: string;
  expectedBrand?: AgentBrand;
  viewMode: ViewMode;
  codexSession: boolean;
  onSendPrompt: (text: string, opts?: { onlyWhenReady?: boolean }) => Promise<void>;
  onSendKeys: (keys: string[]) => Promise<void>;
  onSendText?: (text: string) => Promise<void>;
  onSendRawInput: (data: string) => boolean;
  /** The model and reasoning effort the agent is set to use now, from its transcript. */
  agentSettings?: ChatSettings | null;
  liveChat: ChatTranscript | null;
  codexQueued: boolean;
  /** The settings come from the saved copy shown until the live transcript arrives. */
  agentSettingsCached?: boolean;
}

interface ActiveCommandMatch {
  trigger: '/' | '$';
  query: string;
  start: number;
  end: number;
}

const goalActions: CommandHintItem[] = [
  { name: 'clear', description: 'Remove the current goal' },
  { name: 'edit', description: 'Edit the current goal' },
  { name: 'pause', description: 'Pause the current goal' },
  { name: 'resume', description: 'Continue the current goal' },
].map(action => ({ ...action, trigger: '/', command: '/goal ' + action.name, source: 'builtin' }));

function getActiveCommandToken(value: string, cursorPos: number, codex: boolean): ActiveCommandMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, value.length));
  const before = value.slice(0, safeCursor);
  const after = value.slice(safeCursor);
  // Only activate when cursor is at the end of a token (whitespace or end of string after)
  if (after.length > 0 && !/^[\s\n]/.test(after)) {
    return null;
  }
  if (codex && !after && /^\/goal [a-z]*$/i.test(before)) {
    return { trigger: '/', query: before.slice(1).toLowerCase(), start: 0, end: safeCursor };
  }
  const match = before.match(/(?:^|[\s\n])([/$][a-zA-Z0-9_.:-]*)$/);
  if (!match) return null;
  const token = match[1];
  const trigger = token[0] as '/' | '$';
  const query = token.slice(1);
  if (trigger === '$' && /^[0-9]/.test(query)) return null;
  const start = safeCursor - token.length;
  return { trigger, query, start, end: safeCursor };
}

function filterAndRankCommands(
  items: CommandHintItem[],
  trigger: '/' | '$',
  query: string
): CommandHintItem[] {
  const q = query.toLowerCase();
  const byTrigger = items.filter((item) => item.trigger === trigger);
  if (trigger === '/') {
    // Never turn a partial command such as /go into an unrelated action like /logout.
    if (q.startsWith('goal ')) return goalActions.filter(item => item.name.startsWith(q.slice(5)));
    return byTrigger.filter(item => item.name.toLowerCase().startsWith(q))
      .sort((a, b) => Number(b.name.toLowerCase() === q) - Number(a.name.toLowerCase() === q));
  }
  if (!q) return byTrigger;

  const scored: Array<{ item: CommandHintItem; score: number }> = [];
  for (const item of byTrigger) {
    const nameLower = item.name.toLowerCase();
    const descLower = item.description.toLowerCase();
    let score = 0;
    if (nameLower === q) {
      score = 1000;
    } else if (nameLower.startsWith(q)) {
      score = 700 + (item.source === 'builtin' ? 100 : 0);
    } else if (nameLower.includes(q)) {
      score = 400 + (item.source === 'builtin' ? 50 : 0);
    } else if (descLower.includes(q)) {
      score = 200;
    }
    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return scored.map((s) => s.item);
}

const QUICK_KEYS: { label: string; key: string; tuiOnly?: boolean }[] = [
  { label: 'Esc', key: 'Escape' },
  { label: 'Tab', key: 'Tab' },
  { label: '⇧Tab', key: 'Shift+Tab' },
  { label: 'Ctrl+C', key: 'Ctrl+C' },
  { label: 'Ctrl+D', key: 'Ctrl+D' },
  { label: 'Ctrl+Z', key: 'Ctrl+Z' },
  { label: '↑', key: 'Up' },
  { label: '↓', key: 'Down' },
  { label: '←', key: 'Left' },
  { label: '→', key: 'Right' },
  { label: '⇧←', key: 'Shift+Left' },
  { label: '⇧→', key: 'Shift+Right' },
  { label: 'Enter', key: 'Enter' },
  { label: 'PgUp', key: 'PageUp', tuiOnly: true },
  { label: 'PgDn', key: 'PageDown', tuiOnly: true },
];

const LIVE_KEY_TO_ANSI: Record<'Backspace' | 'Enter' | 'Tab' | 'Escape', string> = {
  Backspace: '\x7f',
  Enter: '\r',
  Tab: '\t',
  Escape: '\x1b',
};

/**
 * Keeps drafts per machine+pane (raw TUI: per machine) and renders a
 * body keyed by that scope, so transient UI state resets when the pane changes.
 */
export const MobileComposer = forwardRef<MobileComposerHandle, MobileComposerProps>(
  function MobileComposer(props, ref) {
    const { pane, panes, machineId, viewMode } = props;
    const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(readDrafts);
    const previousDrafts = useRef(drafts);
    useLayoutEffect(() => {
      const previous = previousDrafts.current;
      previousDrafts.current = drafts;
      // Persist only changed drafts, never live terminal keystrokes or base64 images.
      for (const key of new Set([...previous.keys(), ...drafts.keys()])) {
        const draft = drafts.get(key);
        if (previous.get(key) === draft || JSON.parse(key)[1] === null) continue;
        try {
          if (!draft?.text && !draft?.attachments.length) {
            localStorage.removeItem(DRAFT_PREFIX + key);
          } else {
            const attachments = draft.attachments.map(({ id, name, path, url, size }) => ({ id, name, path, url, size }));
            localStorage.setItem(DRAFT_PREFIX + key, JSON.stringify({ text: draft.text, attachments }));
          }
        } catch { /* In-memory drafts still work when storage is unavailable. */ }
      }
    }, [drafts]);
    const machine = machineId ?? 'local';
    const paneId = viewMode === 'tui' ? null : (pane?.pane_id ?? null);
    const sideId = props.liveChat?.sideChat ? props.liveChat.sessionId : undefined;
    const draftKey = draftKeyOf(machine, paneId, pane?.terminal_id, sideId);

    // An empty snapshot may be transient, so only prune against a non-empty one.
    useEffect(() => {
      if (!panes || panes.length === 0) return;
      const live = new Set(panes.map((p) => draftKeyOf(machine, p.pane_id, p.terminal_id)));
      setDrafts((prev) => {
        let next: Map<string, Draft> | null = null;
        for (const key of prev.keys()) {
          const [m, id, terminal] = JSON.parse(key);
          if (m === machine && id !== null && !live.has(draftKeyOf(m, id, terminal))) {
            next ??= new Map(prev);
            next.delete(key);
          }
        }
        return next ?? prev;
      });
    }, [machine, panes]);

    // `onlyIfPresent` lets async completions skip drafts pruned while in flight.
    const updateDraft = useCallback<DraftUpdate>(
      (fn, onlyIfPresent = false) =>
        setDrafts((prev) => {
          const current = prev.get(draftKey);
          if (!current && onlyIfPresent) return prev;
          const before = current ?? EMPTY_DRAFT;
          const after = fn(before);
          if (after === before) return prev;
          const next = new Map(prev);
          if (isEmptyDraft(after)) next.delete(draftKey);
          else next.set(draftKey, after);
          return next;
        }),
      [draftKey]
    );

    const bodyRef = useRef<Pick<MobileComposerHandle, 'focusInput'> | null>(null);
    useImperativeHandle(
      ref,
      () => ({
        focusInput: () => bodyRef.current?.focusInput(),
        discardDraft: (targetMachineId, targetPaneId, targetTerminalId) => {
          const key = draftKeyOf(targetMachineId, targetPaneId, targetTerminalId);
          setDrafts((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        },
      }),
      []
    );

    if (!pane && !props.openingPaneId && viewMode !== 'tui') return null;

    return (
      <ComposerBody
        key={props.openingPaneId && !sideId ? JSON.stringify(['launch', machine, props.openingPaneId]) : draftKey}
        ref={bodyRef}
        {...props}
        draft={!pane && props.openingPaneId ? EMPTY_DRAFT : drafts.get(draftKey) ?? EMPTY_DRAFT}
        updateDraft={updateDraft}
      />
    );
  }
);

interface ComposerBodyProps extends MobileComposerProps {
  draft: Draft;
  updateDraft: DraftUpdate;
}

const ComposerBody = forwardRef<Pick<MobileComposerHandle, 'focusInput'>, ComposerBodyProps>(
  function ComposerBody(
    {
      pane,
      tab,
      machineId,
      expectedBrand,
      viewMode,
      codexSession,
      onSendPrompt,
      onSendKeys,
      onSendText,
      onSendRawInput,
      agentSettings,
      agentSettingsCached,
      liveChat,
      codexQueued,
      draft,
      updateDraft,
    },
    ref
  ) {
    // Until the terminal is known, keep typing out of the machine-wide TUI draft.
    const [openingText, setOpeningText] = useState('');
    const opening = !pane && viewMode !== 'tui';
    const setText = useCallback((value: string) => {
      if (opening) setOpeningText(value);
      else updateDraft((d) => (d.text === value ? d : { ...d, text: value, sendError: undefined }));
    }, [opening, updateDraft]);
    useLayoutEffect(() => {
      if (!pane || !openingText) return;
      setText(openingText);
      setOpeningText('');
    }, [pane, openingText, setText]);
    // In raw TUI scope the draft text is the TUI command line.
    const { attachments, uploadingCount, uploadError, sending } = draft;
    const text = openingText || draft.text;
    const tuiCommand = text;
    const setTuiCommand = setText;

    const [cursorPos, setCursorPos] = useState(text.length);
    // A restored draft keeps the hint menu closed until the user edits again.
    const [hintDismissed, setHintDismissed] = useState(Boolean(text));
    const [catalog, setCatalog] = useState<{ key: string; items: CommandHintItem[] }>();
    const [hintIndex, setHintIndex] = useState(0);
    const [liveMode, setLiveMode] = useState(false);
    const [liveValue, setLiveValue] = useState('');
    const [showQuickKeys, setShowQuickKeys] = useState(viewMode === 'tui');
    const [sentFeedback, setSentFeedback] = useState<string | null>(null);
    const mountedRef = useRef(false);
    const activeOptionRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const tuiInputRef = useRef<HTMLInputElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const feedbackTimerRef = useRef<number | null>(null);
    const textareaComposingRef = useRef(false);
    const tuiComposingRef = useRef(false);
    const liveComposingRef = useRef(false);
    const lastCompositionEndRef = useRef<{ text: string; ts: number } | null>(null);
    const lastBackspaceTsRef = useRef(0);

    const isUploading = uploadingCount > 0;
    const desktopControls = useDesktopControls();
    const isBlocked = pane?.agent_status === 'blocked';
    const agentMeta = pane ? getAgentMeta(pane, tab) : null;
    const effectiveBrand =
      agentMeta && agentMeta.brand !== 'shell'
        ? agentMeta.brand
        : expectedBrand && expectedBrand !== 'shell'
          ? expectedBrand
          : 'shell';
    const isShellPane = Boolean(pane && effectiveBrand === 'shell');
    const isAgentChatContext = Boolean(pane && !isShellPane && viewMode === 'clean');
    // Which model and reasoning effort this session uses now; a tap opens the agent's own picker.
    // Never while it waits for an answer (the command would be typed into the menu and Enter would
    // pick the highlighted option) or while it works (Codex refuses it, others queue it as a message).
    const modelEffortLabel = isAgentChatContext ? formatModelEffort(agentSettings) : '';
    const modelCommand =
      pane && !isBlocked && pane.agent_status !== 'working' ? modelPickerCommand(effectiveBrand) : null;
    const isTerminalContext = isShellPane || viewMode === 'terminal';
    const canUseLiveMode = viewMode === 'tui' || Boolean(pane && isTerminalContext && onSendText);
    const isLiveActive = canUseLiveMode && liveMode;

    // The server caches discovery. Never reuse a previous pane's results while loading.
    const catalogKey = `${machineId ?? 'local'}::${effectiveBrand}::${pane?.cwd ?? ''}`;
    const commandHints = catalog?.key === catalogKey ? catalog.items : undefined;
    const hasSkillTrigger = commandHints?.some(item => item.trigger === '$');
    useEffect(() => {
      if (!pane || isShellPane) return;
      let cancelled = false;
      void api
        .getCommands(effectiveBrand, pane.cwd, machineId)
        .then((res) => {
          if (cancelled) return;
          const list = Array.isArray(res.commands) ? res.commands : [];
          setCatalog({ key: catalogKey, items: list });
        })
        .catch(() => {
          if (!cancelled) setCatalog(undefined);
        });
      return () => {
        cancelled = true;
      };
    }, [pane?.pane_id, pane?.cwd, effectiveBrand, isShellPane, machineId, catalogKey]);

    const activeToken = useMemo(() => {
      if (!isAgentChatContext || hintDismissed) return null;
      return getActiveCommandToken(text, cursorPos, effectiveBrand === 'codex');
    }, [isAgentChatContext, hintDismissed, text, cursorPos, effectiveBrand]);

    const matchingHints = useMemo(() => {
      if (!activeToken || !commandHints?.length) return [];
      return filterAndRankCommands(commandHints, activeToken.trigger, activeToken.query);
    }, [activeToken, commandHints]);

    const showHintMenu = Boolean(activeToken && matchingHints.length > 0);

    useEffect(() => {
      setHintIndex(0);
    }, [activeToken?.trigger, activeToken?.query]);

    useLayoutEffect(() => {
      activeOptionRef.current?.scrollIntoView({ block: 'nearest' });
    }, [showHintMenu, hintIndex, matchingHints]);

    useImperativeHandle(
      ref,
      () => ({
        focusInput: () => {
          if (viewMode === 'tui' || isLiveActive) {
            tuiInputRef.current?.focus();
          } else {
            textareaRef.current?.focus();
          }
        },
      }),
      [viewMode, isLiveActive]
    );

    useEffect(() => {
      if (viewMode === 'tui') {
        setShowQuickKeys(true);
      } else if (viewMode === 'clean') {
        setShowQuickKeys(false);
      }
      liveComposingRef.current = false;
      tuiComposingRef.current = false;
      textareaComposingRef.current = false;
      setLiveValue('');
    }, [viewMode]);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (feedbackTimerRef.current !== null) {
          window.clearTimeout(feedbackTimerRef.current);
          feedbackTimerRef.current = null;
        }
      };
    }, []);

    const flashFeedback = useCallback((label: string) => {
      if (!mountedRef.current) return;
      setSentFeedback(label);
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      feedbackTimerRef.current = window.setTimeout(() => {
        setSentFeedback(null);
      }, 1200);
    }, []);

    const sendLiveText = useCallback(
      (data: string) => {
        if (!data) return;
        if (viewMode === 'tui') {
          const sent = onSendRawInput(data);
          if (!sent) {
            flashFeedback('Not connected');
          }
          return;
        }
        if (pane && onSendText) {
          void onSendText(data).catch(() => {});
        }
      },
      [viewMode, pane, onSendRawInput, onSendText, flashFeedback]
    );

    const sendLiveKey = useCallback(
      (key: 'Backspace' | 'Enter' | 'Tab' | 'Escape') => {
        if (viewMode === 'tui') {
          const sent = onSendRawInput(LIVE_KEY_TO_ANSI[key]);
          if (!sent) {
            flashFeedback('Not connected');
          }
          return;
        }
        if (pane) {
          void onSendKeys([key]).catch(() => {});
        }
      },
      [viewMode, pane, onSendRawInput, onSendKeys, flashFeedback]
    );

    const toggleLiveMode = useCallback(() => {
      setLiveMode((prev) => {
        const next = !prev;
        liveComposingRef.current = false;
        tuiComposingRef.current = false;
        textareaComposingRef.current = false;
        setLiveValue('');
        requestAnimationFrame(() => {
          if (next || viewMode === 'tui') {
            tuiInputRef.current?.focus();
          } else {
            textareaRef.current?.focus();
          }
        });
        return next;
      });
    }, [viewMode]);

    // Auto-grow textarea up to 128px without redundant reflows while typing single-line text
    const lastTextareaHeightRef = useRef<number>(36);
    const resizeTextarea = useCallback(() => {
      const el = textareaRef.current;
      if (!el) return;
      if (!el.value) {
        if (lastTextareaHeightRef.current !== 36) {
          el.style.height = '36px';
          lastTextareaHeightRef.current = 36;
        }
        return;
      }
      const prevHeight = el.style.height;
      el.style.height = '36px';
      const nextHeight = Math.min(128, Math.max(36, el.scrollHeight));
      if (nextHeight !== lastTextareaHeightRef.current || prevHeight !== `${nextHeight}px`) {
        el.style.height = `${nextHeight}px`;
        lastTextareaHeightRef.current = nextHeight;
      } else {
        el.style.height = prevHeight;
      }
    }, []);

    useEffect(() => {
      resizeTextarea();
    }, [text, resizeTextarea, isLiveActive]);

    const handleKeyTap = useCallback(
      async (keyName: string, displayLabel: string) => {
        if (viewMode === 'tui') {
          const seq = KEY_TO_ANSI[keyName] ?? keyName;
          const sent = onSendRawInput(seq);
          flashFeedback(sent ? displayLabel : 'Not connected');
          return;
        }
        if (!pane) return;
        try {
          await onSendKeys([keyName]);
          flashFeedback(displayLabel);
        } catch {
          // Error surfaced by parent/socket
        }
      },
      [viewMode, pane, onSendKeys, onSendRawInput, flashFeedback]
    );

    const uploadFiles = useCallback(async (files: File[]) => {
      const imageFiles = files.filter(
        (f) => f.type.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(f.name)
      );
      if (imageFiles.length === 0) return;

      updateDraft((d) => ({
        ...d,
        uploadError: null,
        uploadingCount: d.uploadingCount + imageFiles.length,
      }));

      for (const file of imageFiles) {
        try {
          const dataUrl = await readFileAsDataUrl(file);
          const name = getUploadFileName(file);
          const uploaded = await api.uploadImage(name, dataUrl);
          const attachment: UploadedAttachment = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: uploaded.name || name,
            path: uploaded.path,
            url: uploaded.url,
            previewUrl: dataUrl,
            size: uploaded.size,
          };
          updateDraft((d) => ({ ...d, attachments: [...d.attachments, attachment] }), true);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to upload image';
          updateDraft((d) => ({ ...d, uploadError: message }), true);
        } finally {
          updateDraft(
            (d) => ({ ...d, uploadingCount: Math.max(0, d.uploadingCount - 1) }),
            true
          );
        }
      }
    }, [updateDraft]);

    const handleFileChange = useCallback(
      (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files ? Array.from(e.target.files) : [];
        e.target.value = '';
        if (files.length > 0) {
          void uploadFiles(files);
        }
      },
      [uploadFiles]
    );

    const handlePaste = useCallback(
      (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        const imageFiles: File[] = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) imageFiles.push(file);
          }
        }
        if (imageFiles.length > 0) {
          e.preventDefault();
          void uploadFiles(imageFiles);
        }
      },
      [uploadFiles]
    );

    const removeAttachment = useCallback(
      (id: string) => {
        updateDraft((d) => ({ ...d, attachments: d.attachments.filter((item) => item.id !== id) }));
      },
      [updateDraft]
    );

    // Shared by Send and Run. Clears only what was sent, so edits made while
    // sending survive. Never rejects.
    const receipt = draft.receipt;
    const [late, setLate] = useState(false);
    useEffect(() => {
      setLate(false);
      if (!receipt || codexQueued) return;
      const timer = window.setTimeout(() => setLate(true), Math.max(0, receipt.sentAt + 12000 - Date.now()));
      return () => window.clearTimeout(timer);
    }, [receipt, codexQueued]);

    useEffect(() => {
      if (!receipt || liveChat?.source !== 'codex') return;
      const changed = receipt.session && receipt.session !== liveChat.sessionId;
      const users = liveChat.messages.filter(m => m.role === 'user');
      const baseline = users.findIndex(m => messageKey(m) === receipt.after);
      const received = !changed && users.some((m, i) =>
        (baseline >= 0 ? i > baseline : Date.parse(m.timestamp ?? '') >= receipt.sentAt) &&
        m.text.trim().replace(/\r\n/g, '\n') === receipt.prompt
      );
      if (!received && !changed) return;
      updateDraft(d => d.receipt === receipt ? { ...d, receipt: undefined } : d, true);
      if (received) flashFeedback('Codex received');
    }, [receipt, liveChat, updateDraft, flashFeedback]);

    const sendDraft = useCallback(
      async (prompt: string, sentAttachments: UploadedAttachment[], label: string) => {
        const track = effectiveBrand === 'codex' && viewMode === 'clean' && !prompt.startsWith('/');
        const lastUser = liveChat?.messages.filter(m => m.role === 'user').at(-1);
        const pending = track ? {
          prompt: prompt.replace(/\r\n/g, '\n'), session: liveChat?.sessionId,
          after: lastUser && messageKey(lastUser), sentAt: Date.now(),
        } : undefined;
        const sentText = text;
        const sentError = uploadError;
        const sentIds = new Set(sentAttachments.map((a) => a.id));
        updateDraft((d) => ({ ...d, sending: true, sendError: undefined }));
        try {
          await onSendPrompt(prompt);
          updateDraft(
            (d) => ({
              ...d,
              sending: false,
              receipt: pending ?? d.receipt,
              text: d.text === sentText ? '' : d.text,
              attachments: d.attachments.filter((a) => !sentIds.has(a.id)),
              uploadError: d.uploadError === sentError ? null : d.uploadError,
            }),
            true
          );
          if (!track) flashFeedback(label);
        } catch (error) {
          updateDraft((d) => ({
            ...d,
            sending: false,
            sendError: error instanceof ApiError && error.status === 409
              ? error.message : 'Delivery not confirmed. Check the conversation before retrying.',
          }), true);
        }
      },
      [text, uploadError, updateDraft, onSendPrompt, flashFeedback, effectiveBrand, viewMode, liveChat]
    );

    const openModelPicker = useCallback(async () => {
      if (!modelCommand) return;
      try {
        // The server checks the agent again and refuses rather than type into a menu.
        await onSendPrompt(modelCommand, { onlyWhenReady: true });
      } catch {
        flashFeedback('Send failed');
      }
    }, [modelCommand, onSendPrompt, flashFeedback]);

    const handleSubmit = useCallback(async () => {
      const trimmed = text.trim();
      if ((!trimmed && attachments.length === 0) || !pane || sending || isUploading) return;

      let finalPrompt = trimmed;
      if (attachments.length > 0) {
        if (trimmed) {
          const refs = attachments.map((a) => `Attached image: ${a.path}`).join('\n');
          finalPrompt = `${trimmed}\n\n${refs}`;
        } else if (attachments.length === 1) {
          finalPrompt = `Please inspect this image: ${attachments[0].path}`;
        } else {
          const refs = attachments.map((a) => a.path).join('\n');
          finalPrompt = `Please inspect these images:\n${refs}`;
        }
      }

      if (trimmed.startsWith('/')) {
        textareaRef.current?.blur();
      }
      await sendDraft(finalPrompt, attachments, isAgentChatContext ? 'Sent to Herdr' : 'Sent');
    }, [text, attachments, pane, sending, isUploading, sendDraft, isAgentChatContext]);

    // Caret placement for programmatic edits, applied in the commit that renders
    // `text` (or immediately if the textarea already shows it). Dropped if the
    // value no longer matches, so later typing, IME or selection is never clobbered.
    const pendingCaretRef = useRef<{ text: string; caret: number; focus: boolean } | null>(null);
    const applyPendingCaret = useCallback(() => {
      const pending = pendingCaretRef.current;
      pendingCaretRef.current = null;
      const el = textareaRef.current;
      if (!pending || !el || el.value !== pending.text) return;
      if (pending.focus) el.focus();
      else if (document.activeElement !== el) return;
      el.setSelectionRange(pending.caret, pending.caret);
    }, []);
    const placeCaret = useCallback(
      (nextText: string, caret: number, focus: boolean) => {
        pendingCaretRef.current = { text: nextText, caret, focus };
        if (textareaRef.current?.value === nextText) applyPendingCaret();
      },
      [applyPendingCaret]
    );
    useLayoutEffect(applyPendingCaret);

    const applyHintSelection = useCallback(
      (item: CommandHintItem, runImmediately = false) => {
        if (!activeToken) return;
        const needsTrailingSpace =
          !runImmediately && (item.trigger === '$' || Boolean(item.argsHint) || item.source !== 'builtin');
        const inserted = `${item.command}${needsTrailingSpace ? ' ' : ''}`;
        const nextText =
          text.slice(0, activeToken.start) + inserted + text.slice(activeToken.end);
        const nextCaret = activeToken.start + inserted.length;

        if (runImmediately && pane && !sending && !isUploading) {
          const toSend = nextText.trim();
          if (toSend) {
            setHintDismissed(true);
            // Dismiss mobile software keyboard when launching an interactive TUI menu (e.g. /model)
            // so the full screen is available for tapping options and iOS viewport settles cleanly
            if (item.interactive) {
              textareaRef.current?.blur();
            }
            // Attached images stay in the draft rather than being dropped.
            void sendDraft(toSend, [], item.command);
            return;
          }
        }

        setText(nextText);
        setCursorPos(nextCaret);
        setHintDismissed(inserted !== '/goal ');
        placeCaret(nextText, nextCaret, true);
      },
      [activeToken, text, pane, sending, isUploading, sendDraft, placeCaret]
    );

    const switchHintTrigger = useCallback(
      (nextTrigger: '/' | '$') => {
        if (!activeToken) return;
        const nextText = text.slice(0, activeToken.start) + nextTrigger + activeToken.query + text.slice(activeToken.end);
        const nextCaret = activeToken.start + 1 + activeToken.query.length;
        setText(nextText);
        setCursorPos(nextCaret);
        setHintDismissed(false);
        placeCaret(nextText, nextCaret, true);
      },
      [activeToken, text, placeCaret]
    );

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (textareaComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
          return;
        }
        if (showHintMenu) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setHintIndex((i) => (i + 1) % matchingHints.length);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHintIndex((i) => (i - 1 + matchingHints.length) % matchingHints.length);
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            setHintDismissed(true);
            return;
          }
          if (e.key === 'Tab') {
            e.preventDefault();
            const chosen = matchingHints[hintIndex] ?? matchingHints[0];
            if (chosen) applyHintSelection(chosen, false);
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
            const chosen = matchingHints[hintIndex] ?? matchingHints[0];
            // If the user already typed the exact full command (e.g. "/model"), Enter submits it directly!
            if (chosen && !activeToken?.query.startsWith('goal ') && text.trim().toLowerCase() !== chosen.command.toLowerCase()) {
              e.preventDefault();
              applyHintSelection(chosen, false);
              return;
            }
          }
        }
        if (e.key === 'Enter') {
          const isMetaEnter = e.metaKey || e.ctrlKey;
          const isCoarsePointer =
            typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

          if (isMetaEnter || (!e.shiftKey && (isShellPane || !isCoarsePointer))) {
            e.preventDefault();
            void handleSubmit();
          }
        }
      },
      [handleSubmit, isShellPane, showHintMenu, matchingHints, hintIndex, applyHintSelection, text, activeToken]
    );

    const handleLiveCompositionStart = useCallback(() => {
      liveComposingRef.current = true;
    }, []);

    const handleLiveCompositionEnd = useCallback(
      (e: React.CompositionEvent<HTMLInputElement>) => {
        liveComposingRef.current = false;
        const committed = e.currentTarget.value || e.data || '';
        e.currentTarget.value = '';
        setLiveValue('');
        if (committed) {
          lastCompositionEndRef.current = { text: committed, ts: Date.now() };
          sendLiveText(committed);
        }
      },
      [sendLiveText]
    );

    const handleLiveChange = useCallback(
      (e: React.ChangeEvent<HTMLInputElement>) => {
        const nextVal = e.target.value;
        const nativeEvent = e.nativeEvent as InputEvent;
        if (liveComposingRef.current || nativeEvent.isComposing) {
          setLiveValue(nextVal);
          return;
        }
        const recent = lastCompositionEndRef.current;
        if (recent && recent.text === nextVal && Date.now() - recent.ts < 80) {
          lastCompositionEndRef.current = null;
          setLiveValue('');
          return;
        }
        lastCompositionEndRef.current = null;
        setLiveValue('');
        if (nextVal) {
          sendLiveText(nextVal);
        }
      },
      [sendLiveText]
    );

    const handleLiveBeforeInput = useCallback(
      (e: React.FormEvent<HTMLInputElement>) => {
        const nativeEvent = e.nativeEvent as InputEvent;
        if (
          nativeEvent.inputType === 'deleteContentBackward' &&
          !liveComposingRef.current &&
          !nativeEvent.isComposing &&
          e.currentTarget.value.length === 0
        ) {
          const now = Date.now();
          if (now - lastBackspaceTsRef.current > 50) {
            e.preventDefault();
            lastBackspaceTsRef.current = now;
            sendLiveKey('Backspace');
          }
        }
      },
      [sendLiveKey]
    );

    const handleLiveKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (liveComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
          return;
        }
        if (e.key === 'Backspace' && e.currentTarget.value.length === 0) {
          e.preventDefault();
          lastBackspaceTsRef.current = Date.now();
          sendLiveKey('Backspace');
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const pending = e.currentTarget.value;
          if (pending) {
            e.currentTarget.value = '';
            setLiveValue('');
            sendLiveText(pending);
          }
          sendLiveKey('Enter');
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          sendLiveKey('Tab');
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          sendLiveKey('Escape');
        }
      },
      [sendLiveKey, sendLiveText]
    );

    const canSend = Boolean(
      pane && (text.trim() || attachments.length > 0) && !sending && !isUploading
    );

    const feedbackFailed = sentFeedback === 'Not connected' || sentFeedback === 'Send failed';
    const feedbackBadgeClass = feedbackFailed
      ? 'bg-rose-500/15 text-rose-800'
      : 'bg-emerald-500/15 text-emerald-800';

    const waiting = isAgentChatContext && receipt && !codexQueued && !late && !draft.sendError;
    const confirmed = sentFeedback === 'Codex received' || sentFeedback === 'Sent to Herdr';
    // A new draft always gets the send arrow, even if the last receipt just arrived.
    const showReceipt = !canSend && !sending && !draft.sendError && !codexQueued && !receipt && confirmed;
    const showClock = !canSend && !sending && waiting;

    const modeToggleButton = canUseLiveMode ? (
      <button
        type="button"
        onClick={toggleLiveMode}
        aria-label={isLiveActive ? 'Switch to command line mode' : 'Switch to live keys mode'}
        title={isLiveActive ? 'Live keys mode (click for Cmd mode)' : 'Cmd mode (click for Live keys)'}
        className={`flex h-7 shrink-0 items-center justify-center rounded-full border px-2 font-mono text-[10.5px] font-semibold transition-colors active:scale-95 ${
          isLiveActive
            ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-800'
            : 'border-line bg-subtle text-muted hover:border-zinc-300 hover:text-ink'
        }`}
      >
        {isLiveActive ? 'Live' : 'Cmd'}
      </button>
    ) : null;

    return (
      <div className="shrink-0 border-t border-line bg-canvas/95 px-3 pt-2 pb-[var(--composer-safe-bottom,max(0.6rem,env(safe-area-inset-bottom)))] backdrop-blur-xl">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
          {draft.sendError || (feedbackFailed && isAgentChatContext) ? (
            <p role="alert" className="px-1 text-xs text-rose-800">{draft.sendError || sentFeedback}</p>
          ) : codexQueued && isAgentChatContext ? (
            <p role="status" className="px-1 text-xs text-muted">
              Message queued. Codex will read it after the current tool finishes.
            </p>
          ) : receipt && late && isAgentChatContext ? (
            <p role="status" className="px-1 text-xs text-muted">
              Codex receipt unconfirmed. Check before resending.
            </p>
          ) : null}

          {/* Horizontally Scrollable Quick Keys Bar */}
          {showQuickKeys && (
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
              {QUICK_KEYS.filter((item) => viewMode === 'tui' || !item.tuiOnly).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => void handleKeyTap(item.key, item.label)}
                  className="flex h-9 min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-line bg-white px-2.5 font-mono text-xs font-medium whitespace-nowrap text-ink transition-all hover:border-zinc-300 hover:bg-subtle active:scale-95"
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}

          {/* Live Keys Mode (TUI or Shell/Term interactive input with full mobile IME support) */}
          {isLiveActive ? (
            <div className="flex min-w-0 items-center gap-1.5 rounded-[26px] border border-emerald-500/30 bg-white py-1.5 pr-1.5 pl-2.5 shadow-sm transition-colors focus-within:border-emerald-400/60">
              {modeToggleButton}
              <input
                ref={tuiInputRef}
                type="text"
                value={liveValue}
                onChange={handleLiveChange}
                onBeforeInput={handleLiveBeforeInput}
                onCompositionStart={handleLiveCompositionStart}
                onCompositionEnd={handleLiveCompositionEnd}
                onKeyDown={handleLiveKeyDown}
                placeholder="Live keys (type / IME)…"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="send"
                className="min-h-[36px] min-w-0 flex-1 bg-transparent font-mono text-[16px] text-ink placeholder:text-muted focus:outline-none sm:text-[13.5px]"
              />
              {sentFeedback && (
                <span
                  className={`pointer-events-none shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${feedbackBadgeClass}`}
                >
                  {sentFeedback}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowQuickKeys((v) => !v)}
                aria-label="Toggle terminal keys"
                title="Terminal keys"
                className={`flex h-9 w-8 shrink-0 items-center justify-center rounded-full transition-colors active:scale-95 ${
                  showQuickKeys
                    ? 'bg-emerald-500/15 text-emerald-800'
                    : 'text-muted hover:bg-zinc-100 hover:text-ink'
                }`}
              >
                <Keyboard className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => sendLiveKey('Enter')}
                aria-label="Send Enter"
                title="Send Enter"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent text-white transition-all hover:bg-emerald-900 active:scale-90"
              >
                <CornerDownLeft className="h-4 w-4 stroke-[2.5]" />
              </button>
            </div>
          ) : viewMode !== 'tui' ? (
            /* Native Single-Row Prompt Composer (Chat & Term modes) */
            <div className="flex flex-col gap-1.5">
              {uploadError && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-800">
                  <span className="truncate">{uploadError}</span>
                  <button
                    type="button"
                    onClick={() => updateDraft((d) => ({ ...d, uploadError: null }))}
                    aria-label="Dismiss upload error"
                    className="shrink-0 rounded-md p-0.5 text-rose-800 hover:bg-rose-500/20"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {(attachments.length > 0 || isUploading) && (
                <div className="no-scrollbar flex items-center gap-2 overflow-x-auto px-0.5 py-0.5">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="inline-flex max-w-[220px] shrink-0 items-center gap-2 rounded-xl border border-line bg-white py-1 pr-1.5 pl-1.5 shadow-sm"
                    >
                      <img
                        src={att.previewUrl}
                        alt={att.name}
                        className="h-8 w-8 shrink-0 rounded-lg border border-line bg-subtle object-cover"
                      />
                      <span className="truncate font-mono text-[11px] font-medium text-ink">
                        {att.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeAttachment(att.id)}
                        aria-label={`Remove ${att.name}`}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-zinc-100 hover:text-ink"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  {isUploading && (
                    <div className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-2 text-[11px] font-medium text-emerald-800">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>Uploading…</span>
                    </div>
                  )}
                </div>
              )}

              {/* Floating / & $ Command & Skill Hint Picker */}
              {showHintMenu && activeToken && (
                <div
                  role="listbox"
                  aria-label="Command suggestions"
                  className="overflow-hidden rounded-2xl border border-line bg-white/98 shadow-lg backdrop-blur-xl"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5">
                    <div className="flex items-center gap-1.5">
                      {hasSkillTrigger ? (
                        <>
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => switchHintTrigger('/')}
                            className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                              activeToken.trigger === '/'
                                ? 'bg-emerald-500/20 text-emerald-800 border border-emerald-500/35'
                                : 'text-muted hover:bg-zinc-100 hover:text-ink'
                            }`}
                          >
                            <span className="font-mono">/</span>
                            <span>Commands</span>
                          </button>
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => switchHintTrigger('$')}
                            className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                              activeToken.trigger === '$'
                                ? 'bg-violet-500/20 text-violet-800 border border-violet-500/35'
                                : 'text-muted hover:bg-zinc-100 hover:text-ink'
                            }`}
                          >
                            <span className="font-mono">$</span>
                            <span>Skills</span>
                          </button>
                        </>
                      ) : (
                        <span className="text-[11px] font-semibold text-ink">Commands</span>
                      )}
                      <span className="text-[10.5px] text-muted">
                        {matchingHints.length}
                      </span>
                    </div>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setHintDismissed(true)}
                      aria-label="Close command suggestions"
                      className="flex h-6 w-6 items-center justify-center rounded-lg text-muted hover:bg-zinc-100 hover:text-ink"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="max-h-[min(220px,max(96px,calc(var(--app-height,100dvh)-var(--safe-top-effective,0px)-220px)))] overflow-y-auto py-1">
                    {matchingHints.map((item, idx) => {
                      const isActive = idx === hintIndex;
                      return (
                        <div
                          key={`${item.trigger}${item.name}`}
                          ref={isActive ? activeOptionRef : undefined}
                          role="option"
                          aria-selected={isActive}
                          className={`flex items-center gap-2 px-2.5 py-1.5 transition-colors ${
                            isActive ? 'bg-subtle' : 'hover:bg-zinc-100'
                          }`}
                        >
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => applyHintSelection(item, false)}
                            className="flex min-w-0 flex-1 flex-col text-left"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`font-mono text-[12.5px] font-semibold ${
                                  item.trigger === '$' ? 'text-violet-800' : 'text-emerald-800'
                                }`}
                              >
                                {item.command}
                              </span>
                              {item.argsHint && (
                                <span className="truncate font-mono text-[11px] text-muted">
                                  {item.argsHint}
                                </span>
                              )}
                              {item.interactive && (
                                <span className="shrink-0 rounded border border-emerald-500/25 bg-emerald-500/10 px-1 py-0.2 text-[9.5px] font-medium text-emerald-800">
                                  menu
                                </span>
                              )}
                              {item.source === 'skill' && item.trigger === '/' && (
                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-violet-500/25 bg-violet-500/10 px-1 py-0.2 text-[9.5px] font-medium text-violet-800">
                                  <Sparkles className="h-2.5 w-2.5" />
                                  skill
                                </span>
                              )}
                            </div>
                            <span className="truncate text-[11.5px] text-muted">
                              {item.description}
                            </span>
                          </button>
                          {item.trigger === '/' && !['/delete', '/logout', '/approve', '/goal clear'].includes(item.command) && (
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => applyHintSelection(item, true)}
                              aria-label={`Run ${item.command}`}
                              title={`Run ${item.command}`}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-subtle text-body transition-colors hover:border-emerald-400/40 hover:bg-emerald-500/15 hover:text-emerald-800 active:scale-95"
                            >
                              <CornerDownLeft className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Native 2-Row Full-Width Mobile Composer Card (prevents narrow cramped textarea on 390px phones) */}
              <div className="reply-box relative flex min-w-0 flex-col rounded-[22px] border border-line bg-white px-2.5 pt-2 pb-1.5 shadow-sm transition-colors focus-within:border-line">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={handleFileChange}
                  className="hidden"
                />

                {modelEffortLabel && (desktopControls || showQuickKeys) && (
                  <button
                    type="button"
                    data-testid="composer-model-chip"
                    onClick={modelCommand ? () => void openModelPicker() : undefined}
                    disabled={!modelCommand}
                    aria-label={`Model ${modelEffortLabel}${modelCommand ? '. Change model' : ''}`}
                    title={modelCommand ? `Change model (${modelCommand})` : undefined}
                    className={`mb-0.5 inline-flex max-w-full min-w-0 items-center gap-1 self-start rounded-full px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-zinc-100 hover:text-ink active:scale-[0.98] disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-muted ${
                      agentSettingsCached ? 'opacity-60' : ''
                    }`}
                  >
                    <Cpu className="h-3 w-3 shrink-0 text-muted" />
                    <span className="min-w-0 truncate font-medium">{modelEffortLabel}</span>
                    {modelCommand && <ChevronDown className="h-3 w-3 shrink-0 text-muted" />}
                  </button>
                )}

                {/* Row 1: Full-width auto-grow input (16px on mobile so iOS Safari NEVER auto-zooms) */}
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value);
                    setCursorPos(e.target.selectionStart ?? e.target.value.length);
                    setHintDismissed(false);
                  }}
                  onSelect={(e) => {
                    if (textareaComposingRef.current) return;
                    setCursorPos(e.currentTarget.selectionStart ?? text.length);
                  }}
                  onCompositionStart={() => {
                    textareaComposingRef.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    textareaComposingRef.current = false;
                    setText(e.currentTarget.value);
                    setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                  }}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  autoCapitalize={isTerminalContext ? 'none' : undefined}
                  autoCorrect={isTerminalContext ? 'off' : undefined}
                  autoComplete={isTerminalContext ? 'off' : undefined}
                  spellCheck={isTerminalContext ? false : undefined}
                  enterKeyHint={isTerminalContext ? 'send' : undefined}
                  placeholder={
                    attachments.length > 0
                      ? 'Add a message…'
                      : !pane
                        ? 'Message…'
                        : isShellPane
                          ? 'Run command in shell…'
                          : 'Message…'
                  }
                  className={`max-h-[128px] min-h-[36px] w-full resize-none bg-transparent px-1.5 py-1 text-[16px] leading-snug text-ink placeholder:text-muted focus:outline-none disabled:opacity-50 sm:text-[14px] ${
                    isTerminalContext ? 'font-mono' : ''
                  }`}
                />

                {/* Composer actions */}
                <div className="reply-tools mt-0.5 flex items-center justify-between gap-1">
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={!pane || isUploading}
                      aria-label="Attach photo or screenshot"
                      title="Attach photo or screenshot"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-subtle text-body transition-colors hover:bg-zinc-100 hover:text-ink active:scale-95 disabled:opacity-40"
                    >
                      {isUploading ? (
                        <Loader2 className="h-4 w-4 animate-spin text-emerald-800" />
                      ) : (
                        <Plus className="h-4 w-4" />
                      )}
                    </button>

                    {desktopControls && isAgentChatContext && effectiveBrand === 'codex' && (
                      <button
                        type="button"
                        onClick={() => void handleKeyTap('Shift+Left', '⇧←')}
                        disabled={!pane}
                        aria-label="Send Shift+Left"
                        title="Send Shift+← (Codex options / agents)"
                        className="flex h-7 shrink-0 items-center justify-center rounded-full border border-line bg-subtle px-2 font-mono text-[11px] font-medium text-body transition-colors hover:bg-zinc-100 hover:text-ink active:scale-95 disabled:opacity-40"
                      >
                        ⇧←
                      </button>
                    )}

                    {modeToggleButton && <div className="mx-0.5 flex shrink-0">{modeToggleButton}</div>}

                    <button
                      type="button"
                      onClick={() => setShowQuickKeys((v) => !v)}
                      aria-expanded={showQuickKeys}
                      aria-label="Toggle terminal keys"
                      title="Terminal keys"
                      className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors active:scale-95 ${
                        showQuickKeys
                          ? 'bg-emerald-500/15 text-emerald-800'
                          : 'text-muted hover:bg-zinc-100 hover:text-ink'
                      }`}
                    >
                      <Keyboard className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {sentFeedback && !isAgentChatContext && (
                      <span
                        className={`pointer-events-none shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${feedbackBadgeClass}`}
                      >
                        {sentFeedback}
                      </span>
                    )}
                    {isAgentChatContext && (
                      <span role="status" className="sr-only">
                        {sending ? 'Sending' : waiting ? 'Waiting for Codex' : !feedbackFailed && sentFeedback}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleSubmit()}
                      disabled={!canSend}
                      aria-label="Send message"
                      className={`reply-send flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors enabled:active:scale-95 ${
                        canSend || sending || showReceipt
                          ? 'bg-accent text-white enabled:hover:bg-emerald-900'
                          : showClock ? 'bg-reply text-accent' : 'bg-zinc-200 text-muted'
                      }`}
                    >
                      {sending ? <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
                        : showClock ? <Clock className="h-4 w-4" />
                        : showReceipt ? <Check className="h-4 w-4 stroke-[2.5]" />
                        : <ArrowUp className="h-4 w-4 stroke-[2.5]" />}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            /* TUI Cmd Mode */
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (tuiComposingRef.current) return;
                const cmd = tuiCommand;
                // Flush Codex's paste buffer before Enter so it submits instead of inserting a newline.
                const boundary = cmd && codexSession ? KEY_TO_ANSI.Right : '';
                const sent = onSendRawInput(`${cmd}${boundary}\r`);
                if (sent) {
                  setTuiCommand('');
                  flashFeedback(cmd.trim() ? 'Sent' : 'Enter');
                } else {
                  flashFeedback('Not connected');
                }
              }}
              className="flex min-w-0 items-center gap-1.5 rounded-[26px] border border-line bg-white py-1.5 pr-1.5 pl-2.5 shadow-sm transition-colors focus-within:border-line"
            >
              {modeToggleButton}
              <input
                ref={tuiInputRef}
                type="text"
                value={tuiCommand}
                onChange={(e) => setTuiCommand(e.target.value)}
                onCompositionStart={() => {
                  tuiComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  tuiComposingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    (tuiComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229)
                  ) {
                    e.preventDefault();
                  }
                }}
                placeholder="Run command…"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="send"
                className="min-h-[36px] min-w-0 flex-1 bg-transparent font-mono text-[16px] text-ink placeholder:text-muted focus:outline-none sm:text-[13.5px]"
              />
              {sentFeedback && (
                <span
                  className={`pointer-events-none shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${feedbackBadgeClass}`}
                >
                  {sentFeedback}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowQuickKeys((v) => !v)}
                aria-label="Toggle terminal keys"
                title="Terminal keys"
                className={`flex h-9 w-8 shrink-0 items-center justify-center rounded-full transition-colors active:scale-95 ${
                  showQuickKeys
                    ? 'bg-emerald-500/15 text-emerald-800'
                    : 'text-muted hover:bg-zinc-100 hover:text-ink'
                }`}
              >
                <Keyboard className="h-4 w-4" />
              </button>
              <button
                type="submit"
                aria-label="Send command"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent text-white transition-all hover:bg-emerald-900 active:scale-90"
              >
                <ArrowUp className="h-4.5 w-4.5 stroke-[2.5]" />
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }
);
