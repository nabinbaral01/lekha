import { FormEvent, ReactNode, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CheckCheck, Pencil, Plus, Printer, Trash2, UserPlus, Users } from 'lucide-react';
import { BS_MONTHS_EN, BS_MONTHS_NE, fiscalMonths, parseAmount, parseBs, toLatinDigits, todayBs } from '@pa/core';
import { api, del, patch, post, put } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import type { Money } from '../lib/types';
import { Breadcrumb } from '../components/Layout';
import { BsDateInput } from '../components/BsDateInput';
import { Badge, Button, Card, Combobox, Confirm, cx, Empty, ErrorBox, Field, Input, Modal, PageTitle, Select, Spinner, Textarea } from '../components/ui';
import { PrintFooter, ReportHeader } from './Reports';

interface Category { id: string; name: string }
interface Worker { id: string; categoryId: string; name: string; post: string; phone: string; address: string; bankName: string; accountNo: string; monthly: Money; joinedBs: string; note: string; active: boolean }
interface Entry { id: string; workerId: string; bsYear: number; bsMonth: number; basic: Money; allowance: Money; deduction: Money; paidOn: string; note: string }
type Month = { y: number; m: number };

const P = (s: string) => parseAmount(s || '0');
const netOf = (e: Pick<Entry, 'basic' | 'allowance' | 'deduction'>) => P(e.basic) + P(e.allowance) - P(e.deduction);
const soft = (s: string) => {
  try {
    return P(toLatinDigits(s));
  } catch {
    return 0n;
  }
};
const TABS = ['month', 'person', 'year', 'workers', 'categories'] as const;

/** Busy/error state for one change; refreshes the salary data afterwards. */
function useChange() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['salary'] });
      return true;
    } catch (x) {
      setErr(x);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, run, clear: () => setErr(null) };
}

/** तलब: tracked on its own, with no link to vouchers, budget or the cash book. */
export default function SalaryPage() {
  const { t } = useTranslation();
  const { fy, can } = useSession();
  const [tab, setTab] = useState<(typeof TABS)[number]>('month');
  const [person, setPerson] = useState('');
  const all = useQuery({ queryKey: ['salary', 'all'], queryFn: () => api<{ categories: Category[]; workers: Worker[] }>('/salary') });
  const entries = useQuery({ queryKey: ['salary', 'entries', fy?.startYear], queryFn: () => api<Entry[]>(`/salary/entries?startYear=${fy!.startYear}`), enabled: !!fy });
  if (all.error || entries.error) return <ErrorBox error={all.error ?? entries.error} />;
  if (!fy || !all.data || !entries.data) return <Spinner />;
  const data = { ...all.data, entries: entries.data, startYear: fy.startYear, write: can.write };
  const openPerson = (id: string) => (setPerson(id), setTab('person'));
  return (
    <div>
      <Breadcrumb items={[{ label: t('salary.title') }]} />
      <PageTitle
        actions={
          (tab === 'month' || tab === 'person' || tab === 'year') && (
            <Button variant="secondary" onClick={() => window.print()}>
              <Printer className="h-4 w-4" /> {t('common.print')}
            </Button>
          )
        }
      >
        {t('salary.title')}
      </PageTitle>
      <p className="no-print -mt-2 mb-4 text-sm text-subtle">{t('salary.alone')}</p>
      <nav className="no-print mb-4 flex gap-1 overflow-x-auto border-b border-border">
        {TABS.map((k) => (
          <button key={k} onClick={() => setTab(k)} className={cx('whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium', tab === k ? 'border-primary text-primary' : 'border-transparent text-subtle hover:text-fg')}>
            {t(`salary.tab_${k}`)}
          </button>
        ))}
      </nav>
      {!data.workers.length && tab !== 'workers' && tab !== 'categories' ? (
        <Card className="space-y-3 p-8 text-center">
          <Users className="mx-auto h-8 w-8 text-subtle" />
          <p className="text-subtle">{t('salary.start')}</p>
          {data.write && <Button onClick={() => setTab('workers')}>{t('salary.addWorker')}</Button>}
        </Card>
      ) : tab === 'month' ? <MonthTab {...data} openPerson={openPerson} />
        : tab === 'person' ? <PersonTab {...data} id={person || data.workers[0].id} setId={setPerson} />
        : tab === 'year' ? <YearTab {...data} openPerson={openPerson} />
        : tab === 'workers' ? <WorkersTab {...data} openPerson={openPerson} />
        : <CategoriesTab {...data} />}
    </div>
  );
}

interface Data { categories: Category[]; workers: Worker[]; entries: Entry[]; startYear: number; write: boolean }

function useMonths() {
  const { lang, digits } = useFmt();
  const names = lang === 'ne' ? BS_MONTHS_NE : BS_MONTHS_EN;
  return (x: Month, withYear = true) => `${names[x.m - 1]}${withYear ? ` ${digits(x.y)}` : ''}`;
}

/** Rows grouped under their category, categories without rows left out. */
const byCategory = (categories: Category[], workers: Worker[]) => categories.map((c) => ({ c, list: workers.filter((w) => w.categoryId === c.id) })).filter((g) => g.list.length);

function MonthTab({ categories, workers, entries, startYear, write, openPerson }: Data & { openPerson: (id: string) => void }) {
  const { t } = useTranslation();
  const { digits, paisa, money } = useFmt();
  const label = useMonths();
  const months = fiscalMonths(startYear);
  const today = parseBs(todayBs());
  const [i, setI] = useState(() => Math.max(0, months.findIndex((x) => x.y === today.y && x.m === today.m)));
  const mon = months[i];
  const [edit, setEdit] = useState<{ worker: Worker; entry?: Entry } | null>(null);
  const [removing, setRemoving] = useState<{ worker: Worker; entry: Entry } | null>(null);
  const [paying, setPaying] = useState<string | null>(null);
  const s = useChange();
  const of = new Map(entries.filter((e) => e.bsYear === mon.y && e.bsMonth === mon.m).map((e) => [e.workerId, e]));
  const shown = workers.filter((w) => w.active || of.has(w.id));
  const missing = workers.filter((w) => w.active && !of.has(w.id)).length;
  const unpaid = [...of.values()].filter((e) => !e.paidOn);
  const total = (list: Entry[], f: (e: Entry) => bigint) => list.reduce((a, e) => a + f(e), 0n);
  const rows = [...of.values()];
  const sums = (list: Entry[]) => [total(list, (e) => P(e.basic)), total(list, (e) => P(e.allowance)), total(list, (e) => P(e.deduction)), total(list, netOf)];
  return (
    <div className="space-y-4">
      <div className="no-print flex flex-wrap items-end gap-3">
        <Field label={t('salary.month')} className="w-52">
          <Select value={i} onChange={(e) => (setI(Number(e.target.value)), s.clear())}>
            {months.map((x, k) => (
              <option key={k} value={k}>
                {label(x)}
              </option>
            ))}
          </Select>
        </Field>
        {write && missing > 0 && (
          <Button busy={s.busy} onClick={() => s.run(() => post('/salary/entries/fill', mon))}>
            <Plus className="h-4 w-4" /> {t('salary.fill', { n: digits(missing) })}
          </Button>
        )}
        {write && unpaid.length > 0 && (
          <Button variant="secondary" onClick={() => (s.clear(), setPaying(todayBs()))}>
            <CheckCheck className="h-4 w-4" /> {t('salary.payAll', { n: digits(unpaid.length) })}
          </Button>
        )}
      </div>
      {!edit && !removing && paying === null && <ErrorBox error={s.err} />}
      <div className="no-print grid gap-3 sm:grid-cols-3">
        {[[t('salary.net'), total(rows, netOf), ''], [t('salary.paid'), total(rows.filter((e) => e.paidOn), netOf), 'text-success'], [t('salary.unpaid'), total(unpaid, netOf), unpaid.length ? 'text-danger' : '']].map(([k, v, c]) => (
          <Card key={k as string} className="p-4">
            <div className="text-sm text-subtle">{k as string}</div>
            <div className={cx('text-lg font-semibold tabular-nums', c as string)}>रु. {paisa(v as bigint)}</div>
          </Card>
        ))}
      </div>
      <Card className="print-sheet landscape p-4">
        <ReportHeader title={t('salary.sheet')} sub={label(mon)} />
        <div className="overflow-x-auto">
          <table className="form-table w-full min-w-[900px]">
            <thead>
              <tr>
                <th>{t('salary.sn')}</th>
                <th>{t('common.name')}</th>
                <th>{t('salary.post')}</th>
                <th>{t('salary.basic')}</th>
                <th>{t('salary.allowance')}</th>
                <th>{t('salary.deduction')}</th>
                <th>{t('salary.net')}</th>
                <th>{t('salary.paidOn')}</th>
                <th>{t('salary.note')}</th>
                {write && <th className="no-print" />}
              </tr>
            </thead>
            <tbody>
              {byCategory(categories, shown).map(({ c, list }) => [
                <tr key={c.id} className="bg-muted/60">
                  <td colSpan={write ? 10 : 9} className="font-semibold">{c.name}</td>
                </tr>,
                ...list.map((w, k) => {
                  const e = of.get(w.id);
                  return (
                    <tr key={w.id}>
                      <td className="text-center">{digits(k + 1)}</td>
                      <td>
                        <button className="text-left text-primary hover:underline print:text-inherit" onClick={() => openPerson(w.id)}>
                          {w.name}
                        </button>
                      </td>
                      <td>{w.post}</td>
                      <td className="num">{e ? money(e.basic) : <span className="text-subtle">—</span>}</td>
                      <td className="num">{e && P(e.allowance) ? money(e.allowance) : ''}</td>
                      <td className="num">{e && P(e.deduction) ? money(e.deduction) : ''}</td>
                      <td className="num font-semibold">{e ? paisa(netOf(e)) : ''}</td>
                      <td className="whitespace-nowrap text-center">{e && (e.paidOn ? digits(e.paidOn) : <span className="text-danger">{t('salary.unpaid')}</span>)}</td>
                      <td>{e?.note}</td>
                      {write && (
                        <td className="no-print whitespace-nowrap text-center">
                          <IconButton label={`${e ? t('common.edit') : t('common.add')}: ${w.name}`} onClick={() => (s.clear(), setEdit({ worker: w, entry: e }))}>
                            {e ? <Pencil className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
                          </IconButton>
                          {e && (
                            <IconButton danger label={`${t('common.remove')}: ${w.name}`} onClick={() => (s.clear(), setRemoving({ worker: w, entry: e }))}>
                              <Trash2 className="h-4 w-4" />
                            </IconButton>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                }),
                <tr key={`t${c.id}`} className="font-semibold">
                  <td colSpan={3}>{t('common.total')} — {c.name}</td>
                  {sums(list.flatMap((w) => of.get(w.id) ?? [])).map((v, k) => <td key={k} className="num">{paisa(v)}</td>)}
                  <td colSpan={2} />
                  {write && <td className="no-print" />}
                </tr>,
              ])}
            </tbody>
            <tfoot>
              <tr className="total-row font-bold">
                <td colSpan={3}>{t('salary.grand')}</td>
                {sums(rows).map((v, k) => <td key={k} className="num">{paisa(v)}</td>)}
                <td colSpan={2} />
                {write && <td className="no-print" />}
              </tr>
            </tfoot>
          </table>
        </div>
        <PrintFooter />
      </Card>

      {edit && <EntryForm key={edit.worker.id} {...edit} mon={mon} title={`${edit.worker.name} — ${label(mon)}`} onClose={() => setEdit(null)} />}
      <Confirm
        open={!!removing} title={t('common.remove')} message={removing && t('salary.removeEntry', { name: removing.worker.name, month: label(mon) })} busy={s.busy} error={s.err} tone="danger"
        onCancel={() => setRemoving(null)} onConfirm={async () => (await s.run(() => del(`/salary/entries/${removing!.entry.id}`))) && setRemoving(null)}
      />
      <Modal open={paying !== null} onClose={() => setPaying(null)} title={t('salary.payAll', { n: digits(unpaid.length) })}>
        <form onSubmit={async (e) => (e.preventDefault(), (await s.run(() => post('/salary/entries/pay', { ...mon, paidOn: paying }))) && setPaying(null))} className="space-y-4">
          <p className="text-sm">{t('salary.payAllHelp', { month: label(mon) })}</p>
          <Field required label={t('salary.paidOn')}>
            <BsDateInput value={paying ?? ''} onChange={setPaying} />
          </Field>
          <ErrorBox error={s.err} />
          <FormButtons busy={s.busy} disabled={!paying} onClose={() => setPaying(null)} />
        </form>
      </Modal>
    </div>
  );
}

function IconButton({ label, danger, onClick, children }: { label: string; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" title={label} aria-label={label} onClick={onClick} className={cx('rounded p-1.5', danger ? 'text-danger hover:bg-danger-soft' : 'hover:bg-muted')}>
      {children}
    </button>
  );
}

function FormButtons({ busy, disabled, onClose }: { busy: boolean; disabled?: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex justify-end gap-2 sm:col-span-2">
      <Button type="button" variant="secondary" onClick={onClose}>
        {t('common.close')}
      </Button>
      <Button busy={busy} disabled={disabled}>
        {t('common.save')}
      </Button>
    </div>
  );
}

function EntryForm({ worker, entry, mon, title, onClose }: { worker: Worker; entry?: Entry; mon: Month; title: string; onClose: () => void }) {
  const { t } = useTranslation();
  const { paisa } = useFmt();
  const s = useChange();
  const [f, setF] = useState({ basic: entry?.basic ?? worker.monthly, allowance: entry?.allowance ?? '', deduction: entry?.deduction ?? '', paidOn: entry?.paidOn ?? '', note: entry?.note ?? '' });
  const num = (k: 'basic' | 'allowance' | 'deduction') => (
    <Field required={k === 'basic'} label={t(`salary.${k}`)}>
      <Input autoFocus={k === 'basic'} inputMode="decimal" className="text-right" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
    </Field>
  );
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const n = (x: string) => toLatinDigits(x).trim() || '0';
    if (await s.run(() => put('/salary/entries', { ...mon, workerId: worker.id, basic: n(f.basic), allowance: n(f.allowance), deduction: n(f.deduction), paidOn: f.paidOn, note: f.note }))) onClose();
  };
  return (
    <Modal open onClose={onClose} title={title}>
      <form onSubmit={save} className="grid gap-4 sm:grid-cols-2">
        {num('basic')}
        {num('allowance')}
        {num('deduction')}
        <Field label={t('salary.net')}>
          <div className="py-2 text-right text-lg font-semibold tabular-nums">रु. {paisa(soft(f.basic) + soft(f.allowance) - soft(f.deduction))}</div>
        </Field>
        <Field label={t('salary.paidOn')} hint={t('salary.paidOnHint')} className="sm:col-span-2">
          <div className="flex gap-2">
            <div className="flex-1">
              <BsDateInput value={f.paidOn} onChange={(paidOn) => setF({ ...f, paidOn })} />
            </div>
            <Button type="button" variant="secondary" onClick={() => setF({ ...f, paidOn: f.paidOn ? '' : todayBs() })}>
              {f.paidOn ? t('salary.markUnpaid') : t('salary.today')}
            </Button>
          </div>
        </Field>
        <Field label={t('salary.note')} className="sm:col-span-2">
          <Textarea value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        </Field>
        <div className="sm:col-span-2">
          <ErrorBox error={s.err} />
        </div>
        <FormButtons busy={s.busy} disabled={!f.basic.trim()} onClose={onClose} />
      </form>
    </Modal>
  );
}

/** One worker's whole year, month by month. */
function PersonTab({ categories, workers, entries, startYear, write, id, setId }: Data & { id: string; setId: (id: string) => void }) {
  const { t } = useTranslation();
  const { digits, paisa, money } = useFmt();
  const label = useMonths();
  const [edit, setEdit] = useState<{ mon: Month; entry?: Entry } | null>(null);
  const w = workers.find((x) => x.id === id) ?? workers[0];
  const of = (x: Month) => entries.find((e) => e.workerId === w.id && e.bsYear === x.y && e.bsMonth === x.m);
  const mine = fiscalMonths(startYear).flatMap((x) => of(x) ?? []);
  const sum = (f: (e: Entry) => bigint, list = mine) => list.reduce((a, e) => a + f(e), 0n);
  const facts = [categories.find((c) => c.id === w.categoryId)?.name, w.post, w.phone, w.address, [w.bankName, digits(w.accountNo)].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  return (
    <div className="space-y-4">
      <div className="no-print max-w-md">
        <Field label={t('salary.worker')}>
          <Select value={w.id} onChange={(e) => setId(e.target.value)}>
            {byCategory(categories, workers).map(({ c, list }) => (
              <optgroup key={c.id} label={c.name}>
                {list.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name} {x.active ? '' : `(${t('salary.left')})`}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </Field>
      </div>
      <Card className="print-sheet p-4">
        <ReportHeader title={`${t('salary.tab_person')} — ${w.name}`} />
        <p className="mb-3 text-center text-sm">{facts}</p>
        <div className="overflow-x-auto">
          <table className="form-table w-full min-w-[760px]">
            <thead>
              <tr>
                {['month', 'basic', 'allowance', 'deduction', 'net', 'paidOn', 'note'].map((k) => <th key={k}>{t(`salary.${k}`)}</th>)}
                {write && <th className="no-print" />}
              </tr>
            </thead>
            <tbody>
              {fiscalMonths(startYear).map((x) => {
                const e = of(x);
                return (
                  <tr key={x.m}>
                    <td className="whitespace-nowrap">{label(x)}</td>
                    <td className="num">{e ? money(e.basic) : ''}</td>
                    <td className="num">{e && P(e.allowance) ? money(e.allowance) : ''}</td>
                    <td className="num">{e && P(e.deduction) ? money(e.deduction) : ''}</td>
                    <td className="num font-semibold">{e ? paisa(netOf(e)) : ''}</td>
                    <td className="text-center">{e && (e.paidOn ? digits(e.paidOn) : <span className="text-danger">{t('salary.unpaid')}</span>)}</td>
                    <td>{e?.note}</td>
                    {write && (
                      <td className="no-print text-center">
                        <IconButton label={`${e ? t('common.edit') : t('common.add')}: ${label(x)}`} onClick={() => setEdit({ mon: x, entry: e })}>
                          {e ? <Pencil className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
                        </IconButton>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="total-row font-bold">
                <td>{t('common.total')}</td>
                <td className="num">{paisa(sum((e) => P(e.basic)))}</td>
                <td className="num">{paisa(sum((e) => P(e.allowance)))}</td>
                <td className="num">{paisa(sum((e) => P(e.deduction)))}</td>
                <td className="num">{paisa(sum(netOf))}</td>
                <td colSpan={2}>
                  {t('salary.unpaid')}: {paisa(sum(netOf, mine.filter((e) => !e.paidOn)))}
                </td>
                {write && <td className="no-print" />}
              </tr>
            </tfoot>
          </table>
        </div>
        <PrintFooter />
      </Card>
      {edit && <EntryForm worker={w} entry={edit.entry} mon={edit.mon} title={`${w.name} — ${label(edit.mon)}`} onClose={() => setEdit(null)} />}
    </div>
  );
}

/** Everybody's net salary, one column per month. */
function YearTab({ categories, workers, entries, startYear, openPerson }: Data & { openPerson: (id: string) => void }) {
  const { t } = useTranslation();
  const { paisa } = useFmt();
  const label = useMonths();
  const months = fiscalMonths(startYear);
  const net = new Map(entries.map((e) => [`${e.workerId}${e.bsMonth}`, netOf(e)]));
  const shown = workers.filter((w) => w.active || months.some((x) => net.has(w.id + x.m)));
  const cell = (list: Worker[], m?: number) => list.reduce((s, w) => s + months.reduce((a, x) => a + (m === undefined || x.m === m ? net.get(w.id + x.m) ?? 0n : 0n), 0n), 0n);
  const line = (list: Worker[]) => (
    <>
      {months.map((x) => <td key={x.m} className="num">{cell(list, x.m) ? paisa(cell(list, x.m)) : ''}</td>)}
      <td className="num font-semibold">{paisa(cell(list))}</td>
    </>
  );
  return (
    <>
      <Card className="print-sheet landscape p-4">
        <ReportHeader title={t('salary.yearSheet')} />
        <div className="overflow-x-auto">
          <table className="form-table w-full min-w-[1200px] text-xs">
            <thead>
              <tr>
                <th>{t('common.name')}</th>
                {months.map((x) => <th key={x.m}>{label(x, false)}</th>)}
                <th>{t('common.total')}</th>
              </tr>
            </thead>
            <tbody>
              {byCategory(categories, shown).map(({ c, list }) => [
                <tr key={c.id} className="bg-muted/60 font-semibold">
                  <td className="whitespace-nowrap">{c.name}</td>
                  {line(list)}
                </tr>,
                ...list.map((w) => (
                  <tr key={w.id}>
                    <td className="whitespace-nowrap">
                      <button className="text-primary hover:underline print:text-inherit" onClick={() => openPerson(w.id)}>
                        {w.name}
                      </button>
                    </td>
                    {line([w])}
                  </tr>
                )),
              ])}
            </tbody>
            <tfoot>
              <tr className="total-row font-bold">
                <td>{t('salary.grand')}</td>
                {line(shown)}
              </tr>
            </tfoot>
          </table>
        </div>
        <PrintFooter />
      </Card>
    </>
  );
}

const blank = { categoryId: '', name: '', post: '', phone: '', address: '', bankName: '', accountNo: '', monthly: '', joinedBs: '', note: '', active: true };

function WorkersTab({ categories, workers, write, openPerson }: Data & { openPerson: (id: string) => void }) {
  const { t } = useTranslation();
  const { digits, money } = useFmt();
  const [only, setOnly] = useState('');
  const [edit, setEdit] = useState<Worker | 'new' | null>(null);
  const [removing, setRemoving] = useState<Worker | null>(null);
  const s = useChange();
  const groups = byCategory(categories, workers).filter((g) => !only || g.c.id === only);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Field label={t('salary.category')} className="w-64">
          <Select value={only} onChange={(e) => setOnly(e.target.value)}>
            <option value="">{t('common.all')}</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
        {write && (
          <Button onClick={() => setEdit('new')}>
            <UserPlus className="h-4 w-4" /> {t('salary.addWorker')}
          </Button>
        )}
      </div>
      {!groups.length && <Card><Empty /></Card>}
      {groups.map(({ c, list }) => (
        <Card key={c.id} className="overflow-x-auto">
          <div className="border-b border-border px-4 py-3 font-semibold">
            {c.name} <span className="font-normal text-subtle">({digits(list.filter((w) => w.active).length)})</span>
          </div>
          <table className="w-full text-sm">
            <tbody>
              {list.map((w) => (
                <tr key={w.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-2">
                    <button className="font-medium text-primary hover:underline" onClick={() => openPerson(w.id)}>
                      {w.name}
                    </button>{' '}
                    {!w.active && <Badge>{t('salary.left')}</Badge>}
                    <div className="text-xs text-subtle">{[w.post, digits(w.phone), w.address].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td className="px-4 py-2 text-subtle">
                    {w.bankName} {digits(w.accountNo)}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {money(w.monthly)}
                    <div className="text-xs text-subtle">{t('salary.perMonth')}</div>
                  </td>
                  {write && (
                    <td className="whitespace-nowrap px-4 py-2 text-right">
                      <IconButton label={`${t('common.edit')}: ${w.name}`} onClick={() => setEdit(w)}>
                        <Pencil className="h-4 w-4" />
                      </IconButton>
                      {w.active && (
                        <IconButton danger label={`${t('common.remove')}: ${w.name}`} onClick={() => (s.clear(), setRemoving(w))}>
                          <Trash2 className="h-4 w-4" />
                        </IconButton>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ))}
      {edit && <WorkerForm categories={categories} initial={edit === 'new' ? undefined : edit} category={only} onClose={() => setEdit(null)} />}
      <Confirm
        open={!!removing} title={t('common.remove')} message={removing && t('salary.removeWorker', { name: removing.name })} busy={s.busy} error={s.err} tone="danger"
        onCancel={() => setRemoving(null)} onConfirm={async () => (await s.run(() => del(`/salary/workers/${removing!.id}`))) && setRemoving(null)}
      />
    </div>
  );
}

const NEW = '__new__';

function WorkerForm({ categories, initial, category, onClose }: { categories: Category[]; initial?: Worker; category: string; onClose: () => void }) {
  const { t } = useTranslation();
  const s = useChange();
  const [f, setF] = useState({ ...blank, categoryId: category || categories[0]?.id || NEW, ...(initial ?? {}) });
  const [fresh, setFresh] = useState('');
  const d = useChange();
  const [removing, setRemoving] = useState<Category | null>(null);
  const text = (k: 'name' | 'post' | 'phone' | 'address' | 'bankName' | 'accountNo', label: string) => (
    <Field required={k === 'name'} label={label}>
      <Input autoFocus={k === 'name'} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
    </Field>
  );
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await s.run(async () => {
      let categoryId = f.categoryId;
      if (categoryId === NEW) {
        categoryId = (await post<Category>('/salary/categories', { name: fresh })).id;
        setF((x) => ({ ...x, categoryId })); // if the worker is then refused, a second try must not add it again
      }
      const body = { categoryId, name: f.name, post: f.post, phone: toLatinDigits(f.phone), address: f.address, bankName: f.bankName, accountNo: toLatinDigits(f.accountNo), monthly: toLatinDigits(f.monthly), joinedBs: f.joinedBs, note: f.note, active: f.active };
      return initial ? patch(`/salary/workers/${initial.id}`, body) : post('/salary/workers', body);
    });
    if (ok) onClose();
  };
  return (
    <>
    <Modal open onClose={() => !removing && onClose()} title={initial ? t('common.edit') : t('salary.addWorker')}>
      <form onSubmit={save} className="grid gap-4 sm:grid-cols-2">
        {text('name', t('common.name'))}
        <Field required label={t('salary.category')}>
          <Combobox
            items={categories}
            value={f.categoryId}
            onChange={(categoryId) => setF({ ...f, categoryId })}
            getKey={(c) => c.id}
            getLabel={(c) => c.name}
            placeholder={`+ ${t('salary.addCategory')}`}
            onRemove={(c) => (d.clear(), setRemoving(c))}
            footer={
              <button type="button" onClick={() => setF({ ...f, categoryId: NEW })} className="flex w-full items-center gap-2 border-t border-border px-3 py-2 text-sm font-medium text-primary hover:bg-primary-soft">
                <Plus className="h-4 w-4" /> {t('salary.addCategory')}
              </button>
            }
          />
        </Field>
        {f.categoryId === NEW && (
          <Field required label={t('salary.categoryName')} hint={t('salary.categoryHint')} className="sm:col-span-2">
            <Input value={fresh} onChange={(e) => setFresh(e.target.value)} />
          </Field>
        )}
        <Field required label={t('salary.monthly')} hint={initial ? t('salary.monthlyHint') : undefined}>
          <Input inputMode="decimal" className="text-right" value={f.monthly} onChange={(e) => setF({ ...f, monthly: e.target.value })} />
        </Field>
        {text('post', t('salary.post'))}
        {text('phone', t('payeeForm.phone'))}
        {text('address', t('payeeForm.address'))}
        {text('bankName', t('payeeForm.bankName'))}
        {text('accountNo', t('salary.accountNo'))}
        <Field label={t('salary.joined')}>
          <BsDateInput value={f.joinedBs} onChange={(joinedBs) => setF({ ...f, joinedBs })} />
        </Field>
        <Field label={t('salary.note')}>
          <Input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        </Field>
        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> {t('salary.working')}
        </label>
        <div className="sm:col-span-2">
          <ErrorBox error={s.err} />
        </div>
        <FormButtons busy={s.busy} disabled={!f.name.trim() || !f.monthly.trim() || (f.categoryId === NEW && !fresh.trim())} onClose={onClose} />
      </form>
    </Modal>
    <Confirm
      open={!!removing} title={t('common.remove')} message={removing && t('salary.removeCategory', { name: removing.name })} busy={d.busy} error={d.err} tone="danger"
      onCancel={() => setRemoving(null)}
      onConfirm={async () => {
        const gone = removing!.id;
        if (!(await d.run(() => del(`/salary/categories/${gone}`)))) return;
        setF((x) => (x.categoryId === gone ? { ...x, categoryId: categories.find((c) => c.id !== gone)?.id ?? NEW } : x));
        setRemoving(null);
      }}
    />
    </>
  );
}

function CategoriesTab({ categories, workers, write }: Data) {
  const { t } = useTranslation();
  const { digits } = useFmt();
  const s = useChange();
  const [edit, setEdit] = useState<{ id?: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<Category | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (await s.run(() => (edit!.id ? patch(`/salary/categories/${edit!.id}`, { name: edit!.name }) : post('/salary/categories', { name: edit!.name })))) setEdit(null);
  };
  return (
    <div className="max-w-2xl space-y-4">
      {write && (
        <div className="flex justify-end">
          <Button onClick={() => (s.clear(), setEdit({ name: '' }))}>
            <Plus className="h-4 w-4" /> {t('salary.addCategory')}
          </Button>
        </div>
      )}
      <Card>
        {!categories.length && <Empty />}
        {categories.map((c) => (
          <div key={c.id} className="flex items-center justify-between border-b border-border px-4 py-2 last:border-0">
            <span>
              <span className="font-medium">{c.name}</span> <span className="text-sm text-subtle">· {t('salary.people', { n: digits(workers.filter((w) => w.categoryId === c.id && w.active).length) })}</span>
            </span>
            {write && (
              <span>
                <IconButton label={`${t('common.edit')}: ${c.name}`} onClick={() => (s.clear(), setEdit({ ...c }))}>
                  <Pencil className="h-4 w-4" />
                </IconButton>
                <IconButton danger label={`${t('common.remove')}: ${c.name}`} onClick={() => (s.clear(), setRemoving(c))}>
                  <Trash2 className="h-4 w-4" />
                </IconButton>
              </span>
            )}
          </div>
        ))}
      </Card>
      <Modal open={!!edit} onClose={() => setEdit(null)} title={edit?.id ? t('common.edit') : t('salary.addCategory')}>
        <form onSubmit={save} className="space-y-4">
          <Field required label={t('salary.categoryName')} hint={t('salary.categoryHint')}>
            <Input autoFocus value={edit?.name ?? ''} onChange={(e) => setEdit({ ...edit!, name: e.target.value })} />
          </Field>
          <ErrorBox error={s.err} />
          <FormButtons busy={s.busy} disabled={!edit?.name.trim()} onClose={() => setEdit(null)} />
        </form>
      </Modal>
      <Confirm
        open={!!removing} title={t('common.remove')} message={removing && t('salary.removeCategory', { name: removing.name })} busy={s.busy} error={s.err} tone="danger"
        onCancel={() => setRemoving(null)} onConfirm={async () => (await s.run(() => del(`/salary/categories/${removing!.id}`))) && setRemoving(null)}
      />
    </div>
  );
}
