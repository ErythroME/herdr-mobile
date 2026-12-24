import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api';

const priority = { high: '优先', normal: '常规', low: '稍后' };
const relation = { same: '合为同一目标', separate: '分开跟进', supports: '支持此目标', requires: '依赖此项' };
const input = 'mt-1 block w-full min-w-0 rounded-xl border border-line bg-white p-2.5 text-base text-ink';
const button = 'min-h-11 text-sm font-medium text-accent disabled:opacity-50';
const when = (at: number) => new Date(at * 1000).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

interface Plan {
  title: string;
  priority: keyof typeof priority;
  acceptance: string;
  next_step: string;
  paused: boolean;
}

interface Work extends Plan {
  id: string;
  version: string;
  group: string;
  actor: string;
  state: string;
  evidence: string;
  reason: string;
  risk: string;
  idea: string;
  source: string;
  closed: boolean;
  manual: boolean;
  due: number | null;
  updated: number;
  goals: string[];
  links: { id: string; title: string; version: string; kind: keyof typeof relation; reverse: boolean }[];
  before: Plan | null;
  note: string;
  can_undo: boolean;
}

interface Snapshot {
  health: string;
  slot: string;
  focus: string;
  check: string[];
  groups: { name: string; frequency: string; items: Work[] }[];
}

type Change = Record<string, unknown>;

function Editor({ item, items, save, busy }: {
  item: Work | null; items: Work[]; save: (data: Change) => void; busy: boolean;
}) {
  const [action, setAction] = useState(item ? 'correct' : 'add');
  const [pause, setPause] = useState('');
  const [kind, setKind] = useState('');
  const [error, setError] = useState('');
  const choices = kind === 'unlink' ? item?.links ?? [] : items.filter(x => x !== item);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const read = (key: string) => String(form.get(key) ?? '').trim();
    const data: Change = { action, note: read('note') };
    if (action !== 'idea') {
      if (!read('title')) return setError('请填写工作目标。');
      for (const key of ['title', 'group', 'acceptance', 'priority'] as const) {
        if (read(key) && read(key) !== item?.[key]) data[key] = read(key);
      }
      if (pause) {
        data.paused = pause === 'pause';
        if (data.paused && read('until')) {
          const until = Date.parse(read('until') + '+08:00');
          if (!(until > Date.now())) return setError('请选择将来的复核时间。');
          data.until = until / 1000;
        }
      }
      if (kind) {
        const target = choices.find(other => other.id === read('target'));
        if (!target) return setError('请选择关联事项。');
        if (kind === 'unlink') data.unlink = target.id;
        else Object.assign(data, { link: target.id, kind });
        data.target_version = target.version;
      }
    }
    if (Object.keys(data).length === 2 && !data.note) return setError('请修改安排或填写说明。');
    setError('');
    save(data);
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="min-w-0 space-y-3 text-sm">
        {item && <label className="block">这次调整属于
          <select className={input} value={action} onChange={e => setAction(e.target.value)}>
            <option value="correct">纠正原来的理解</option>
            <option value="decide">从现在起改变决定</option>
            <option value="idea">只是设想，不改计划</option>
          </select>
        </label>}
        <fieldset disabled={action === 'idea'} hidden={action === 'idea'} className="min-w-0 space-y-3">
          <label className="block">工作目标
            <textarea className={input} name="title" maxLength={240} rows={2} required readOnly={item?.closed} defaultValue={item?.title} />
          </label>
          <label className="block">主线
            <input className={input} name="group" maxLength={40} defaultValue={item?.group} list="work-lanes" />
            <datalist id="work-lanes">{[...new Set(items.map(i => i.group))].map(g => <option key={g} value={g} />)}</datalist>
          </label>
          {item && <>
            <label className="block">验收条件
              <textarea className={input} name="acceptance" maxLength={240} rows={2} readOnly={item.closed} defaultValue={item.acceptance} />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label>优先级
                <select className={input} name="priority" defaultValue={item.priority}>
                  {Object.entries(priority).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
                </select>
              </label>
              <label>跟进安排
                <select className={input} disabled={item.closed} value={pause} onChange={e => setPause(e.target.value)}>
                  <option value="">保持现状</option><option value="pause">暂停</option>
                  {item.paused && <option value="resume">解除暂停</option>}
                </select>
              </label>
            </div>
            {pause === 'pause' && <label className="block">到期复核时间（北京时间，留空则持续暂停）
              <input type="datetime-local" name="until" className={input} />
            </label>}
            {items.length > 1 && <label className="block">与其他工作的关系
              <select className={input} value={kind} onChange={e => setKind(e.target.value)}>
                <option value="">不改变关联</option>
                {Object.entries(relation).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
                {item.links.length > 0 && <option value="unlink">解除关联</option>}
              </select>
            </label>}
            {kind && <label className="block">关联事项
              <select className={input} key={kind} name="target" required defaultValue="">
                <option value="">请选择事项</option>
                {choices.map(x => <option key={x.id} value={x.id}>{'group' in x ? x.group + '：' : ''}{x.title}</option>)}
              </select>
            </label>}
          </>}
        </fieldset>
        {item && <label className="block">补充说明
          <textarea className={input} name="note" rows={2} maxLength={300} required={action === 'idea'}
            placeholder={action === 'idea' ? '记录想法，不改变当前安排。' : '说明原因或需要查证的内容。'} />
        </label>}
        {error && <p role="alert" className="text-rose-800">{error}</p>}
        <button className="min-h-11 rounded-xl bg-accent px-6 font-semibold text-white disabled:opacity-50">
          {item ? '保存调整' : '添加目标'}
        </button>
      </fieldset>
    </form>
  );
}

export function WorkMap({ onClose }: { onClose: () => void }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [editor, setEditor] = useState<Work | null>();
  const [full, setFull] = useState(false);
  const [lane, setLane] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const items = snapshot?.groups.flatMap(g => g.items) ?? [];

  async function load(change?: Change) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    setBusy(true);
    setError('');
    setNotice('');
    let saved = '';
    let changedId: string | undefined;
    try {
      if (change) {
        const receipt = await api.workMap<{ id: string; message: string }>(signal, change);
        if (signal.aborted) return;
        saved = receipt.message;
        changedId = receipt.id;
        setEditor(undefined);
        setSnapshot(undefined);
      }
      const next = await api.workMap<Snapshot>(signal);
      if (!signal.aborted) {
        setSnapshot(next);
        const current = next.groups.find(g => g.items.some(i => i.id === changedId));
        if (change?.action === 'add') setFull(true);
        if (current && (change?.action === 'add' || full)) setLane(current.name);
        else if (!next.groups.some(g => g.name === lane)) setLane('');
      }
    } catch (err) {
      if (signal.aborted) return;
      setError(err instanceof ApiError && err.status === 409
        ? '未保存。请检查填写内容；如果记录已更新，请重新读取后再试。'
        : change && !saved ? '无法确认保存结果，请重新读取后查看。' : '暂时无法读取电脑上的工作记录。');
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setNotice(saved);
        setBusy(false);
        body.current?.scrollTo(0, 0);
      }
    }
  }
  useEffect(() => {
    void load();
    return () => { request.current?.abort(); request.current = null; };
  }, []);

  function back() {
    if (editor === undefined) onClose();
    else if (!busy) { setEditor(undefined); setError(''); }
  }
  function edit(item: Work | null) {
    setError('');
    setNotice('');
    setEditor(item);
    body.current?.scrollTo(0, 0);
  }
  const submit = (item: Work | null, data: Change) =>
    load({ note: '', ...data, ...(item && { id: item.id, version: item.version }) });

  function row(item: Work) {
    const old = item.before;
    return (
      <article key={item.id} className="space-y-1 py-3">
        <h4 className="font-semibold">{item.title}</h4>
        <p className="text-sm text-muted">{[priority[item.priority], item.actor, item.paused ? '已暂停' : item.state].filter(Boolean).join('　')}</p>
        {!full && item.reason && !item.risk && item.state !== '需你决定' && <p className="text-sm text-amber-900">{item.reason}</p>}
        {item.risk && <p className="text-amber-900">风险：{item.risk}</p>}
        {item.evidence && <p>进展：{item.evidence}</p>}
        {item.closed && !item.next_step ? <p>无需跟进</p> :
          <p>下一步：{item.next_step || '待查证'}{item.due ? '（' + when(item.due) + ' CST 复核）' : ''}</p>}
        {item.idea && <p>仅供考虑：{item.idea}</p>}
        <details className="space-y-1 text-sm text-body">
          <summary className="cursor-pointer py-2 text-accent">依据和原判断</summary>
          {item.acceptance && <p>验收条件：{item.acceptance}</p>}
          <p>来源：{item.manual ? '本人补充' : item.source}</p>
          {item.links.map(x => <p key={x.id}>{x.reverse && x.kind === 'supports' ? '由此项支持' :
            x.reverse && x.kind === 'requires' ? '此项依赖当前工作' : relation[x.kind]}：{x.title}</p>)}
          {item.note && <p>我的说明：{item.note}</p>}
          {old && <p>调整前：{[old.title, priority[old.priority], old.paused ? '已暂停' : '', old.acceptance, old.next_step].filter(Boolean).join('；')}</p>}
          <p>最近更新：{when(item.updated)} CST</p>
        </details>
        <div className="flex flex-wrap gap-x-6">
          {!full && <button className={button} onClick={() => submit(item, { action: 'review' })}>核对无误</button>}
          <button className={button} onClick={() => edit(item)}>调整</button>
          {item.can_undo && <button className={button} onClick={() => submit(item, { action: 'undo' })}>撤回上次调整</button>}
        </div>
      </article>
    );
  }

  const groups = snapshot?.groups.filter(g => !lane || lane === g.name) ?? [];
  const frequencies = new Set(groups.map(g => g.frequency));
  const check = snapshot?.check.map(id => items.find(i => i.id === id)).filter((i): i is Work => !!i) ?? [];
  const recent = [...new Set(check.map(i => i.group))];
  return createPortal(
    <dialog ref={node => { if (node && !node.open) node.showModal(); }} aria-label="工作核对"
      onCancel={e => { e.preventDefault(); back(); }} onKeyDown={e => e.stopPropagation()}
      className="m-auto h-dvh max-h-dvh w-full max-w-3xl bg-canvas text-ink backdrop:bg-ink/30">
      <div className="flex h-full flex-col">
        <header className="pt-safe flex shrink-0 items-center gap-2 border-b border-line px-2">
          <button className="flex h-11 w-11 items-center justify-center" aria-label="返回" onClick={back}>
            <ChevronLeft className="h-5 w-5" />
          </button>
          <h2 className="font-semibold">{editor === undefined ? '工作核对' : editor ? '调整工作' : '补充目标'}</h2>
          {editor === undefined && <button aria-label="重新读取" className="ml-auto flex h-11 w-11 items-center justify-center"
            disabled={busy} onClick={() => load()}><RefreshCw className="h-4 w-4" /></button>}
        </header>
        <div ref={body} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-3 pb-[calc(var(--safe-bottom,0px)+2rem)] [overflow-wrap:anywhere]">
          {notice && <p role="status" className="mb-2 text-accent">{notice}</p>}
          {error && <p role="alert" className="mb-2 text-rose-800">{error}</p>}
          {busy && <p role="status" className="text-sm text-muted">正在更新…</p>}
          {editor !== undefined ? <Editor item={editor} items={items} save={data => submit(editor, data)} busy={busy} /> :
            snapshot && <fieldset disabled={busy} className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-x-5">
                {['近期核对', '工作全貌'].map((text, index) => <button key={text} aria-pressed={full === !!index}
                  className="min-h-11 text-body aria-pressed:border-b-2 aria-pressed:border-accent aria-pressed:font-semibold"
                  onClick={() => { setFull(!!index); setLane(''); }}>{text}</button>)}
                <button className={'ml-auto ' + button} onClick={() => edit(null)}>补充目标</button>
              </div>
              {snapshot.health && <p className="text-rose-800">{snapshot.health}</p>}
              {full ? <>
                <select className={input} aria-label="筛选主线" value={lane} onChange={e => setLane(e.target.value)}>
                  <option value="">所有主线</option>
                  {snapshot.groups.map(g => <option key={g.name}>{g.name}</option>)}
                </select>
                {frequencies.size === 1 && <p className="text-sm text-muted">建议核对频率：{groups[0].frequency}</p>}
                {!groups.length && <p>还没有工作记录。</p>}
                {groups.map(g => <details key={g.name} open={!!lane || groups.length === 1}>
                  <summary className="cursor-pointer py-2 font-semibold">{g.name}
                    <span className="ml-3 text-sm font-normal text-muted">{g.items.length} 项{frequencies.size > 1 && '　' + g.frequency}</span>
                  </summary>
                  <div className="divide-y divide-line">{g.items.map(row)}</div>
                </details>)}
              </> : <>
                <p className="text-sm text-muted">{snapshot.slot} CST {snapshot.focus}</p>
                {!recent.length && <p>近期没有需要核对的变化。</p>}
                {recent.map(name => <section key={name}>
                  <h3 className="pt-2 text-sm font-semibold text-muted">{name}</h3>
                  <div className="divide-y divide-line">{check.filter(i => i.group === name).map(row)}</div>
                </section>)}
              </>}
            </fieldset>}
        </div>
      </div>
    </dialog>, document.body,
  );
}
