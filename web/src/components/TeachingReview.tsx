import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api, ApiError, type TeachingQuestion, type TeachingSubmission } from '../api';
import type { ReportLink } from './ReportReader';
import type { PaneInfo } from '../types';
import { paneReview, type TeachingFrame } from '../teachingPane';

type Pending = Extract<TeachingQuestion, { state: 'open' }>;
type Previous = Extract<TeachingQuestion, { state: 'answered' | 'inactive' }>;
const primary = 'min-h-11 rounded-xl bg-accent px-6 font-semibold text-white active:bg-emerald-900 disabled:opacity-50';
const secondary = 'min-h-11 rounded-xl px-3 text-body active:bg-subtle disabled:opacity-50';

function QuestionForm({ item, progress, disabled, save }: {
  item: Pending;
  progress: string;
  disabled: boolean;
  save: (submission: TeachingSubmission) => void;
}) {
  const [option, setOption] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const elapsed = useRef(0);
  const since = useRef<number | null>(null);

  // Match the desktop review: count time focused on this question only.
  function pause() {
    if (since.current !== null) elapsed.current += performance.now() - since.current;
    since.current = null;
  }
  function resume() {
    if (!document.hidden && document.hasFocus() && form.current?.matches(':focus-within')) {
      since.current ??= performance.now();
    }
  }
  useEffect(() => {
    const visibility = () => document.hidden ? pause() : resume();
    window.addEventListener('blur', pause);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', pause);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  function submit(action: 'skip' | 'answer') {
    pause();
    save({
      id: item.id, revision: item.revision, action,
      option: action === 'answer' ? option : null,
      reason: action === 'answer' ? reason.trim() : '',
      seconds: Math.min(300, Math.round(elapsed.current / 1000)),
    });
  }

  return (
    <form ref={form} onFocus={resume} onBlur={pause} onSubmit={event => {
      event.preventDefault();
      if (option !== null || reason.trim()) submit('answer');
    }}>
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="text-lg font-semibold">{item.topic}</h3>
        <span className="shrink-0 text-sm tabular-nums text-muted">{progress}</span>
      </div>
      <p className="mt-2 leading-relaxed text-body">{item.situation}</p>
      <fieldset disabled={disabled} className="mt-5 min-w-0 space-y-2">
        <legend className="mb-2 text-balance font-semibold">{item.question}</legend>
        {item.options.map((label, index) => (
          <label key={index} className="flex min-h-12 cursor-pointer items-start gap-3 rounded-xl bg-white p-3 ring-1 ring-inset ring-line has-checked:ring-accent has-checked:bg-reply">
            <input type="radio" name="option" value={index} checked={option === index}
              onChange={() => setOption(index)} className="mt-1 h-4 w-4 shrink-0 accent-accent" />
            <span className="text-balance">{label}</span>
          </label>
        ))}
        <textarea name="reason" rows={2} maxLength={500} aria-label="你的想法或例外情况"
          placeholder="也可以直接写你的想法，或补充例外情况。"
          className="block w-full rounded-xl border border-line bg-white p-3 text-base placeholder:text-muted focus:outline-accent"
          value={reason} onChange={event => setReason(event.target.value)} />
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <button type="submit" className={primary} disabled={option === null && !reason.trim()}>提交</button>
          <button type="button" className={secondary} onClick={() => submit('skip')}>跳过</button>
          {option !== null && (
            <button type="button" className="ml-auto min-h-11 text-sm text-accent" onClick={() => setOption(null)}>清除选择</button>
          )}
        </div>
      </fieldset>
      <p className="mt-2 text-sm text-muted">仅供 Trainer 学习，不会执行操作或改变授权。</p>
    </form>
  );
}

type TeachingSource = { link: ReportLink; pane?: never } | { link?: never; pane: PaneInfo };

export function TeachingReview({ link, pane }: TeachingSource) {
  const [questions, setQuestions] = useState<TeachingQuestion[]>();
  const frame = useRef<TeachingFrame | null>(null);
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const [resultId, setResultId] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const section = useRef<HTMLElement>(null);

  const load = useCallback(async (submission?: TeachingSubmission) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const response = link ? await api.teaching(link, controller.signal, submission)
        : await paneReview(paneRef.current!, controller.signal, frame.current?.revision, submission);
      if (controller.signal.aborted) return;
      if (!Array.isArray(response.questions)) throw new Error();
      if (!link) frame.current = response as TeachingFrame;
      setQuestions(response.questions);
      if (submission?.action === 'answer') setResultId(submission.id);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof ApiError && err.status === 409
        ? '题目或回答已更新，请刷新后再试。'
        : submission ? '未能确认保存结果，请刷新后查看。' : '无法获取题目，请刷新后再试。');
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }, [link]);

  useEffect(() => {
    void load();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  const today = questions?.filter(q => q.today) ?? [];
  const pending = today.filter((q): q is Pending => q.state === 'open');
  const answers = (questions ?? []).filter((q): q is Previous => q.state === 'answered' || q.state === 'inactive')
    .sort((a, b) => b.at - a.at);
  const result = answers.find(q => q.id === resultId);
  const history = answers.filter(q => q !== result);
  const current = result ? undefined : pending[0];
  const disabled = busy || !!error;

  useEffect(() => {
    if (!questions && !error) return;
    section.current?.focus({ preventScroll: true });
    section.current?.scrollIntoView({ block: 'start' });
  }, [current?.id, result?.id, error, !!questions]);

  function answer(item: Previous, next = false) {
    return (
      <article key={item.id} className="space-y-3">
        {item.state === 'inactive' ? (
          <p className="text-muted">{new Date(item.at * 1000).toLocaleString('zh-CN')} 的回答已停止使用。</p>
        ) : (
          <>
            <h3 className="text-lg font-semibold">{item.topic}</h3>
            <p>{item.question}</p>
            <dl className="whitespace-pre-wrap text-body">
              <dt className="mb-1 font-semibold text-accent">你的回答</dt>
              <dd>{[item.choice, item.reason].filter(Boolean).join('\n')}</dd>
              <dt className="mt-4 mb-1 font-semibold text-ink">原判断</dt>
              <dd>{item.prediction}</dd>
            </dl>
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {next && (
            <button type="button" disabled={disabled} className={primary} onClick={() => setResultId(undefined)}>下一题</button>
          )}
          <button type="button" disabled={disabled} className={secondary} onClick={() => load({
            id: item.id, revision: item.revision, action: 'withdraw', option: null, reason: '', seconds: 0,
          })}>撤回回答</button>
        </div>
      </article>
    );
  }

  return (
    <section ref={section} tabIndex={-1} aria-label="教学反馈" aria-busy={busy}
      className="scroll-mt-4 space-y-6 text-base leading-relaxed [overflow-wrap:anywhere]">
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 text-sm text-rose-800">
          <span>{error}</span>
          <button type="button" className="min-h-11 font-semibold text-accent" onClick={() => load()}>刷新</button>
        </div>
      )}
      {busy && <Loader2 role="status" aria-label="处理中" className="mx-auto h-5 w-5 text-muted motion-safe:animate-spin" />}
      {result ? answer(result, pending.length > 0) : current ? (
        <QuestionForm key={current.id + ':' + current.revision} item={current} disabled={disabled}
          progress={frame.current ? frame.current.position + ' / ' + frame.current.total
            : (today.length - pending.length + 1) + ' / ' + today.length} save={load} />
      ) : questions && (
        <p role="status" className="text-body">今天没有待答的题目。</p>
      )}
      {history.length > 0 && (
        <details className="space-y-5">
          <summary className="cursor-pointer py-3 font-semibold">最近的回答</summary>
          {history.map(item => answer(item))}
        </details>
      )}
    </section>
  );
}
