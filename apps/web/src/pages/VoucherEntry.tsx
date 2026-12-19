import { KeyboardEvent, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Eye, Plus, Save, Trash2, UserPlus } from 'lucide-react';
import { computeContingency, computeTds, formatNepali, parseAmount, toLatinDigits, TdsRounding } from '@pa/core';
import { api, ApiError, post, put } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import type { Account, BudgetHead, Payee } from '../lib/types';
import { FundCrumb, useFund } from '../components/Layout';
import { BsDateInput } from '../components/BsDateInput';
import { Form203, F203Data } from '../components/Form203';
import { PayeeForm } from '../components/PayeeForm';
import { AdvanceRow, settlementOf, SettlementPicker, SettlementSummary, useAdvances } from '../components/Advance';
import { contingencyRate, ContingencySection, percentToBp, usesContingency } from '../components/Contingency';
import { CorrectDialog } from '../components/CorrectDialog';
import { RemovePayee } from '../components/RemovePayee';
import { TaxDepositSection, useTaxDeposit } from '../components/TaxDeposit';
import { Badge, Button, Card, Combobox, cx, ErrorBox, Field, Input, Modal, PageTitle, Select, Spinner, Textarea } from '../components/ui';

interface PayRow {
  payeeId: string | null;
  billNo: string;
  billDateBs: string;
  gross: string;
  vatIncluded: boolean;
  contingency: boolean;
  taxCode: string;
  override: boolean;
  tdsOverride: string;
  tdsOverrideReason: string;
}
type Mode = 'PAYMENT' | 'ADVANCE' | 'SETTLEMENT' | 'MANUAL';
interface ManualLine {
  side: 'DR' | 'CR';
  accountId: string | null;
  amount: string;
  activityNo: string;
  componentNo: string;
  src1Agency: string;
  src1Method: string;
  src2Agency: string;
  src2Method: string;
}
const emptyPay = (): PayRow => ({ payeeId: null, billNo: '', billDateBs: '', gross: '', vatIncluded: false, contingency: false, taxCode: 'NON_VAT_FIRM', override: false, tdsOverride: '', tdsOverrideReason: '' });
const emptyLine = (side: 'DR' | 'CR'): ManualLine => ({ side, accountId: null, amount: '', activityNo: '', componentNo: '', src1Agency: '', src1Method: '', src2Agency: '', src2Method: '' });

const amt = (s: string): bigint | null => {
  try {
    const v = parseAmount(toLatinDigits(s));
    return v > 0n ? v : null;
  } catch {
    return null;
  }
};

/** Enter moves to the next field, like filling the paper form (Shift+Enter goes back). */
function enterToNext(e: KeyboardEvent<HTMLFormElement>) {
  const el = e.target as HTMLElement;
  if (e.key !== 'Enter' || e.defaultPrevented || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON') return;
  e.preventDefault();
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])'));
  const i = items.indexOf(el);
  items[e.shiftKey ? i - 1 : i + 1]?.focus();
}

export default function VoucherEntry() {
  const { t } = useTranslation();
  const { id } = useParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const { fund, base } = useFund();
  const { meta, fy } = useSession();
  const { money, paisa, name, digits } = useFmt();

  const defaultDate = meta && fy ? (meta.todayBs >= fy.startBs && meta.todayBs <= fy.endBs ? meta.todayBs : fy.startBs) : '';
  // The पेस्की page opens this form ready for giving or settling.
  const [asked] = useSearchParams();
  const [mode, setMode] = useState<Mode>(() => (['ADVANCE', 'SETTLEMENT'].includes(asked.get('mode') ?? '') ? (asked.get('mode') as Mode) : 'PAYMENT'));
  const [adv, setAdv] = useState({ payeeId: null as string | null, amount: '', dueBs: '', headId: null as string | null, method: 'EFT' });
  const [settle, setSettle] = useState({ advanceId: asked.get('advance') ?? '', returned: '' });
  const [h, setH] = useState({ type: 'NORMAL', dateBs: defaultDate, budgetSubHeadId: '', projectName: '', eftRef: '', narration: '' });
  const [allHeads, setAllHeads] = useState(false);
  const [pay, setPay] = useState({ expenseAccountId: null as string | null, paymentMethod: 'EFT', activityNo: '', componentNo: '', src1Agency: '', src1Method: '', src2Agency: '', src2Method: '' });
  const [rows, setRows] = useState<PayRow[]>([emptyPay()]);
  const [lines, setLines] = useState<ManualLine[]>([emptyLine('DR'), emptyLine('CR')]);
  const deposit = useTaxDeposit();
  const [contRate, setContRate] = useState('');
  const [version, setVersion] = useState<number | undefined>();
  const [err, setErr] = useState<unknown>(null);
  // An error message is about what was sent: once the user edits the form again, it no longer applies.
  useEffect(() => setErr(null), [h, pay, rows, lines, mode, deposit.value, contRate, adv, settle]);
  const [warn, setWarn] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<F203Data | null>(null);
  const [newPayeeFor, setNewPayeeFor] = useState<number | null>(null);
  const [correctOpen, setCorrectOpen] = useState(false);

  const heads = useQuery({ queryKey: ['budget-position', fund.id, fy?.id], queryFn: () => api<BudgetHead[]>(`/funds/${fund.id}/budget-position?fy=${fy!.id}`), enabled: !!fy });
  const payees = useQuery({ queryKey: ['payees'], queryFn: () => api<Payee[]>('/payees?all=true') });
  const [removingPayee, setRemovingPayee] = useState<Payee | null>(null);
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => api<Account[]>('/accounts') });
  const balances = useQuery({ queryKey: ['account-balances', fund.id, fy?.id], queryFn: () => api<{ id: string; balance: string }[]>(`/funds/${fund.id}/account-balances?fy=${fy!.id}`), enabled: !!fy });
  const existing = useQuery({ queryKey: ['voucher', id], queryFn: () => api<any>(`/vouchers/${id}`), enabled: !!id }); // eslint-disable-line @typescript-eslint/no-explicit-any

  useEffect(() => {
    if (!h.dateBs && defaultDate) setH((x) => ({ ...x, dateBs: defaultDate }));
  }, [defaultDate]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load an existing draft for editing.
  useEffect(() => {
    const v = existing.data;
    if (!v) return;
    setVersion(v.version);
    setH({ type: v.type, dateBs: v.dateBs, budgetSubHeadId: v.budgetSubHeadId ?? '', projectName: v.projectName, eftRef: v.eftRef, narration: v.narration });
    if (v.mode === 'ADVANCE') {
      setMode('ADVANCE');
      const p = v.payees[0];
      setAdv({ payeeId: p?.payeeId ?? null, amount: v.totalAmount, dueBs: v.dueBs, headId: v.advanceHeadId, method: p?.accountNo ? 'EFT' : 'CHEQUE' });
    } else if (v.mode === 'PAYMENT' || v.mode === 'SETTLEMENT') {
      setMode(v.mode);
      if (v.mode === 'SETTLEMENT') setSettle({ advanceId: v.advanceId ?? '', returned: v.lines.find((l: { accountKind: string; side: string }) => l.accountKind === 'BANK' && l.side === 'DR')?.amount ?? '' });
      setContRate(v.contingencyBp ? String(v.contingencyBp / 100) : '');
      const exp = v.lines.find((l: { accountKind: string }) => l.accountKind === 'EXPENSE');
      setPay({ expenseAccountId: exp?.accountId ?? null, paymentMethod: v.payees.every((p: { accountNo: string }) => p.accountNo) ? 'EFT' : 'CHEQUE', activityNo: exp?.activityNo ?? '', componentNo: exp?.componentNo ?? '', src1Agency: exp?.src1Agency ?? '', src1Method: exp?.src1Method ?? '', src2Agency: exp?.src2Agency ?? '', src2Method: exp?.src2Method ?? '' });
      if (!v.payees.length) setRows([emptyPay()]);
      else setRows(
        v.payees.map((p: { payeeId: string; billNo: string; billDateBs: string; gross: string; vatIncluded: boolean; contingency: boolean; taxCode: string; tds: string; tdsOverrideReason: string | null }) => ({
          payeeId: p.payeeId, billNo: p.billNo, billDateBs: p.billDateBs, gross: p.gross, vatIncluded: p.vatIncluded, contingency: !!p.contingency, taxCode: p.taxCode ?? 'NON_VAT_FIRM',
          override: !!p.tdsOverrideReason && p.taxCode !== 'EXEMPT', tdsOverride: p.tds, tdsOverrideReason: p.tdsOverrideReason ?? '',
        })),
      );
    } else {
      setMode('MANUAL');
      setLines(v.lines.map((l: ManualLine) => ({ ...l })));
    }
  }, [existing.data]);

  const rule = (code: string) => meta?.taxRules.find((r) => r.code === code);
  const calc = (r: PayRow) => {
    const g = amt(r.gross);
    const tr = rule(r.taxCode);
    if (!g || !tr || !meta) return null;
    const c = computeTds({ bill: g, vatIncluded: r.vatIncluded, rateBp: tr.rateBp, vatRateBp: meta.org.vatRateBp, rounding: meta.org.tdsRounding as TdsRounding });
    const o = r.override ? amt(r.tdsOverride) ?? (r.tdsOverride.trim() === '0' ? 0n : null) : null;
    const tds = o ?? c.tds;
    return { ...c, tds, net: g - tds };
  };
  /** Ticking "includes VAT" also moves a firm's bill between the VAT and non-VAT tax types, so the two never disagree. */
  const setVat = (i: number, vatIncluded: boolean) => {
    const [from, to] = vatIncluded ? ['NON_VAT_FIRM', 'VAT_SUPPLIER'] : ['VAT_SUPPLIER', 'NON_VAT_FIRM'];
    setRow(i, { vatIncluded, ...(rows[i].taxCode === from && rule(to)?.active ? { taxCode: to } : {}) });
  };
  const totals = useMemo(() => {
    let gross = 0n;
    let tds = 0n;
    for (const r of rows) {
      const c = calc(r);
      if (c) (gross += amt(r.gross)!), (tds += c.tds);
    }
    return { gross, tds, net: gross - tds };
  }, [rows, meta]); // eslint-disable-line react-hooks/exhaustive-deps
  // Contingency: charged to the head on top of the bills; the payee's money does not change.
  const counted = mode === 'PAYMENT' && usesContingency(fund) && rows.some((r) => r.contingency);
  const contBp = counted ? percentToBp(contRate) ?? 0 : 0;
  const contingency = useMemo(
    () => computeContingency({ bills: rows.filter((r) => r.contingency).map((r) => ({ bill: amt(r.gross) ?? 0n, vatIncluded: r.vatIncluded })), rateBp: contBp, vatRateBp: meta?.org.vatRateBp, rounding: meta?.org.tdsRounding as TdsRounding | undefined }),
    [rows, contBp, meta],
  );
  const expense = totals.gross + contingency.contingency;
  const manualTotals = useMemo(() => {
    let dr = 0n;
    let cr = 0n;
    for (const l of lines) {
      const a = amt(l.amount) ?? 0n;
      l.side === 'DR' ? (dr += a) : (cr += a);
    }
    return { dr, cr };
  }, [lines]);

  const head = heads.data?.find((x) => x.id === pay.expenseAccountId);
  // When the fund has its own heads (e.g. the अनुदान programme) or a budget, list only heads that are
  // its own or have a budget this year; otherwise all. The checkbox shows everything.
  const ownHeads = !!heads.data?.some((x) => x.source === fund.source);
  const hasBudget = !!heads.data?.some((x) => parseAmount(x.allocated) !== 0n);
  const narrowed = ownHeads || hasBudget;
  // Correcting a finalised voucher (reached through CorrectVoucher): its own amount is already counted as spent.
  const correcting = existing.data?.status === 'APPROVED' && !!meta?.org.editFinalised;
  const alreadySpent = correcting ? (existing.data.lines as { accountKind: string; accountId: string; amount: string }[]).filter((l) => l.accountKind === 'EXPENSE' && l.accountId === pay.expenseAccountId).reduce((s, l) => s + parseAmount(l.amount), 0n) : 0n;
  const remainingAfter = head ? parseAmount(head.remaining) + alreadySpent - expense : null;

  const payeeById = (pid: string | null) => payees.data?.find((p) => p.id === pid);
  const pickPayee = (i: number, pid: string, fresh?: Payee) => {
    const p = fresh ?? payeeById(pid);
    setRows((rs) =>
      rs.map((r, k) =>
        k !== i ? r : { ...r, payeeId: pid, vatIncluded: !!p?.vatRegistered, taxCode: p?.defaultTaxCode || (p?.vatRegistered ? 'VAT_SUPPLIER' : p?.payeeType === 'INDIVIDUAL' ? 'INDIVIDUAL_SERVICE' : 'NON_VAT_FIRM') },
      ),
    );
  };
  const setRow = (i: number, patch: Partial<PayRow>) => setRows((rs) => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const setLine = (i: number, patch: Partial<ManualLine>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));

  // पेस्की फर्छ्यौट: what the person still holds (a finalised settlement being corrected gives its own part back first).
  const advances = useAdvances(fund.id, mode === 'SETTLEMENT');
  const ownPart = correcting && existing.data.mode === 'SETTLEMENT' ? (existing.data.lines as { accountKind: string; amount: string }[]).filter((l) => l.accountKind === 'ADVANCE').reduce((s, l) => s + parseAmount(l.amount), 0n) : 0n;
  const openAdvances = (advances.data?.advances ?? []).filter((a) => parseAmount(a.outstanding) > 0n || a.id === settle.advanceId);
  const chosenAdvance: AdvanceRow | undefined = openAdvances.find((a) => a.id === settle.advanceId);
  const outstanding = chosenAdvance ? parseAmount(chosenAdvance.outstanding) + (existing.data?.advanceId === chosenAdvance.id ? ownPart : 0n) : 0n;
  const returned = amt(settle.returned) ?? 0n;
  const settlement = settlementOf({ gross: totals.gross, tds: totals.tds, returned, outstanding });
  const pickAdvance = (a?: AdvanceRow) => {
    setSettle((x) => ({ ...x, advanceId: a?.id ?? '' }));
    if (a?.head && !pay.expenseAccountId) setPay((p) => ({ ...p, expenseAccountId: a.head!.id }));
  };
  useEffect(() => {
    if (!id && chosenAdvance?.head) pickAdvance(chosenAdvance); // arriving from the पेस्की page with one already chosen
  }, [chosenAdvance?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const bills = (list: PayRow[]) =>
    list.map((r) => ({
      payeeId: r.payeeId,
      billNo: r.billNo,
      billDateBs: r.billDateBs,
      gross: toLatinDigits(r.gross),
      vatIncluded: r.vatIncluded,
      contingency: counted && r.contingency,
      taxCode: r.taxCode,
      ...(r.override ? { tdsOverride: toLatinDigits(r.tdsOverride || '0') } : {}),
      ...(r.override || r.taxCode === 'EXEMPT' ? { tdsOverrideReason: r.tdsOverrideReason } : {}),
    }));
  const body = (confirmDuplicate = false) => ({
    ...h,
    budgetSubHeadId: h.budgetSubHeadId || null,
    mode,
    confirmDuplicate,
    version,
    ...(id ? { voucherId: id } : {}),
    ...(mode === 'ADVANCE'
      ? { advance: { payeeId: adv.payeeId, amount: toLatinDigits(adv.amount), dueBs: adv.dueBs, paymentMethod: adv.method, ...(adv.headId ? { expenseAccountId: adv.headId } : {}) } }
      : mode === 'SETTLEMENT'
      ? (() => {
          // Only money returned, no bills: the empty bill row is left out.
          const used = rows.filter((r) => r.payeeId || r.gross.trim());
          const { expenseAccountId, paymentMethod: _, ...src } = pay;
          return { settlement: { ...src, advanceId: settle.advanceId, ...(used.length && expenseAccountId ? { expenseAccountId } : {}), payees: bills(used), returned: toLatinDigits(settle.returned.trim() || '0') } };
        })()
      : mode === 'PAYMENT'
      ? {
          payment: {
            ...pay,
            ...(contBp ? { contingencyBp: contBp } : {}),
            payees: bills(rows),
          },
        }
      : { lines: lines.map((l) => ({ ...l, amount: toLatinDigits(l.amount) })) }),
  });

  const run = async (kind: 'preview' | 'save' | 'submit', confirmDuplicate = false) => {
    setBusy(kind);
    setErr(null);
    setWarn(null);
    try {
      if (kind === 'preview') {
        const p = await post<F203Data & { total: string }>(`/funds/${fund.id}/vouchers/preview`, body(confirmDuplicate));
        setPreview({ ...p, mode, advance: chosenAdvance ? { number: chosenAdvance.number, dateBs: chosenAdvance.dateBs, payees: [{ name: chosenAdvance.name, pan: '', bankName: '', accountNo: '' }] } : null, type: h.type, number: null, dateBs: h.dateBs, eftRef: h.eftRef, projectName: h.projectName, narration: h.narration, totals: { debit: p.total, credit: p.total }, budgetSubHead: meta?.subHeads.find((s) => s.id === h.budgetSubHeadId) ?? null });
        return;
      }
      const v = id ? await put<{ id: string; version: number }>(`/vouchers/${id}`, body(confirmDuplicate)) : await post<{ id: string; version: number }>(`/funds/${fund.id}/vouchers`, body(confirmDuplicate));
      if (kind === 'submit') {
        // Finalise straight away (no approval step). If that fails (e.g. over budget), the voucher is already
        // saved as a draft: open it, with the reason, instead of letting a second click save it twice.
        try {
          await post(`/vouchers/${v.id}/approve`, { version: v.version, ...((mode === 'PAYMENT' || mode === 'SETTLEMENT') && h.type === 'NORMAL' ? deposit.body(totals.tds, h.dateBs) : {}) });
        } catch (x) {
          qc.invalidateQueries();
          const e = x instanceof ApiError ? x : new ApiError(0, 'ERROR');
          nav(`${base}/vouchers/${v.id}`, { state: { taxDeposit: deposit.value, postError: { status: e.status, code: e.code, params: e.params, issues: e.issues } } });
          return;
        }
      }
      qc.invalidateQueries();
      nav(`${base}/vouchers/${v.id}`);
    } catch (x) {
      if (x instanceof ApiError && x.code === 'VOUCHER_WARNINGS') setWarn(x);
      else setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const [lastAction, setLastAction] = useState<'preview' | 'save' | 'submit'>('save');
  const act = (k: 'preview' | 'save' | 'submit') => (setLastAction(k), run(k));

  if (!meta || !fy || heads.isLoading || (id && existing.isLoading)) return <Spinner />;
  if (existing.data && existing.data.status !== 'DRAFT' && !correcting) return <ErrorBox error={new ApiError(409, 'VOUCHER_NOT_DRAFT')} />;
  const headLabel = (x: BudgetHead) => `${x.code}${x.activityNo ? `/${x.activityNo}` : ''} · ${name(x)}`;
  const accLabel = (a: Account) => `${a.code}${a.activityNo ? `/${a.activityNo}` : ''} · ${name(a)}`;
  // Only accounts this fund may use; heads with a budget first, then bank, cash and the rest, then heads without one.
  const budgetOf = new Map((heads.data ?? []).map((x) => [x.id, x]));
  const balanceOf = new Map((balances.data ?? []).map((x) => [x.id, parseAmount(x.balance)]));
  const rank = (a: Account) => (a.kind === 'EXPENSE' ? (parseAmount(budgetOf.get(a.id)?.allocated ?? '0') !== 0n ? 0 : 9) : 1 + ['BANK', 'CASH', 'TDS_PAYABLE', 'ADVANCE', 'DEPOSIT', 'REVENUE', 'OTHER'].indexOf(a.kind));
  const manualAccounts = (accounts.data ?? [])
    .filter((a) => a.active && (a.kind !== 'EXPENSE' || a.nature === fund.nature) && (!a.source || a.source === fund.source))
    .sort((a, b) => rank(a) - rank(b));
  /** Money beside an account: budget left on an expense head, otherwise its balance in its usual direction. */
  const accountMoney = (a: Account): { label: string; value: bigint } | null => {
    if (a.kind === 'EXPENSE') return budgetOf.has(a.id) ? { label: t('entry.budgetLeft'), value: parseAmount(budgetOf.get(a.id)!.remaining) } : null;
    const b = balanceOf.get(a.id);
    if (b === undefined) return null;
    const credit = a.kind === 'REVENUE' || a.kind === 'TDS_PAYABLE' || a.kind === 'DEPOSIT';
    return { label: t(a.kind === 'REVENUE' ? 'entry.received' : a.kind === 'TDS_PAYABLE' ? 'entry.toDeposit' : 'entry.balance'), value: credit ? -b : b };
  };
  const moneyTag = (a: Account) => {
    const m = accountMoney(a);
    if (!m) return null;
    const bad = a.kind === 'EXPENSE' ? m.value <= 0n : m.value < 0n;
    return (
      <span className={cx('whitespace-nowrap tabular-nums', bad ? 'text-danger' : 'text-subtle')}>
        {m.label}: {paisa(m.value)}
      </span>
    );
  };

  return (
    <div>
      <FundCrumb page={t('nav.voucherEntry')} />
      <PageTitle actions={<Badge tone="primary">{t('voucher.form')}</Badge>}>
        {correcting ? `${t('correct.title')} — ${t('voucher.number')} ${digits(existing.data.number)}` : t('nav.voucherEntry')} — {name(fund)}
      </PageTitle>
      <p className="no-print -mt-2 mb-3 text-sm text-subtle">
        <span className="text-danger">*</span> {t('common.requiredHint')}
      </p>

      <form onKeyDown={enterToNext} onSubmit={(e) => e.preventDefault()} className="space-y-4">
        {/* Header (Form 203 top section) */}
        <Card className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field required label={t('common.date')}>
            <BsDateInput autoFocus value={h.dateBs} onChange={(v) => setH({ ...h, dateBs: v })} min={fy.startBs} max={fy.endBs} />
          </Field>
          <Field label={t('voucher.type')}>
            <Select value={h.type} onChange={(e) => setH({ ...h, type: e.target.value })}>
              {['NORMAL', 'ADJUSTMENT', 'REVERSAL'].map((k) => (
                <option key={k} value={k}>
                  {t(`vtype.${k}`)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('voucher.subHead')}>
            <Select value={h.budgetSubHeadId} onChange={(e) => setH({ ...h, budgetSubHeadId: e.target.value })}>
              <option value="">—</option>
              {meta.subHeads.map((s) => (
                <option key={s.id} value={s.id}>
                  {digits(s.code)} {name(s)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('voucher.project')} className="lg:col-span-2">
            <Input value={h.projectName} onChange={(e) => setH({ ...h, projectName: e.target.value })} />
          </Field>
          <Field label={t('voucher.eft')}>
            <Input value={h.eftRef} onChange={(e) => setH({ ...h, eftRef: e.target.value })} />
          </Field>
        </Card>

        {/* Mode switch */}
        {(!id || (correcting && existing.data.mode === 'PAYMENT')) && (
          <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1 sm:w-fit">
            {((id ? ['PAYMENT', 'ADVANCE'] : ['PAYMENT', 'ADVANCE', 'SETTLEMENT', 'MANUAL']) as Mode[]).map((m) => (
              <button type="button" key={m} onClick={() => setMode(m)} className={cx('flex-1 rounded-md px-4 py-2 text-sm font-medium sm:flex-none', mode === m ? 'bg-surface shadow-sm' : 'text-subtle')}>
                {t({ PAYMENT: 'entry.modePayment', ADVANCE: 'entry.modeAdvance', SETTLEMENT: 'entry.modeSettlement', MANUAL: 'entry.modeManual' }[m])}
              </button>
            ))}
          </div>
        )}

        {mode === 'ADVANCE' ? (
          <Card className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
            <p className="text-sm text-subtle sm:col-span-2 lg:col-span-3">{t('advance.giveHelp')}</p>
            <Field required label={t('advance.holder')}>
              <Combobox
                items={(payees.data ?? []).filter((x) => x.active || x.id === adv.payeeId)}
                value={adv.payeeId}
                onChange={(v) => setAdv({ ...adv, payeeId: v, method: payeeById(v)?.accountNo ? 'EFT' : 'CHEQUE' })}
                getKey={(x) => x.id}
                getLabel={(x) => `${x.name}${x.pan ? ` (${x.pan})` : ''}`}
                placeholder={t('advance.chooseHolder')}
                footer={
                  <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setNewPayeeFor(-1)} className="flex w-full items-center gap-2 border-t border-border px-3 py-2 text-sm font-medium text-primary hover:bg-primary-soft">
                    <UserPlus className="h-4 w-4" /> {t('entry.newPayee')}
                  </button>
                }
              />
            </Field>
            <Field required label={t('advance.amount')}>
              <Input inputMode="decimal" className="text-right text-lg tabular-nums" value={adv.amount} onChange={(e) => setAdv({ ...adv, amount: e.target.value })} />
            </Field>
            <Field label={t('advance.due')} hint={t('advance.dueHint')}>
              <BsDateInput value={adv.dueBs} onChange={(dueBs) => setAdv({ ...adv, dueBs })} min={h.dateBs} />
            </Field>
            <Field label={t('advance.head')} hint={t('advance.headHint')} className="sm:col-span-2">
              <Combobox
                items={(heads.data ?? []).filter((x) => !narrowed || x.id === adv.headId || x.source === fund.source || parseAmount(x.allocated) !== 0n)}
                value={adv.headId}
                onChange={(v) => setAdv({ ...adv, headId: v })}
                getKey={(x) => x.id}
                getLabel={headLabel}
                placeholder={t('entry.chooseHead')}
                renderItem={(x) => (
                  <div className="flex justify-between gap-3">
                    <span>{headLabel(x)}</span>
                    <span className={cx('tabular-nums', parseAmount(x.remaining) <= 0n ? 'text-danger' : 'text-subtle')}>
                      {t('entry.budgetLeft')}: {money(x.remaining)}
                    </span>
                  </div>
                )}
              />
            </Field>
            <Field required label={t('entry.method')}>
              <Select value={adv.method} onChange={(e) => setAdv({ ...adv, method: e.target.value })}>
                <option value="EFT">{t('entry.EFT')}</option>
                <option value="CHEQUE">{t('entry.CHEQUE')}</option>
              </Select>
            </Field>
            <table className="w-full max-w-lg text-sm sm:col-span-2 lg:col-span-3">
              <tbody>
                {(['dr', 'cr'] as const).map((s) => (
                  <tr key={s} className={cx('border-t border-border', s === 'cr' && 'border-b')}>
                    <td className="w-12 py-1.5">{t(`ledger.${s}`)}</td>
                    <td className="py-1.5">{t(s === 'dr' ? 'ledger.kind.ADVANCE' : 'ledger.kind.BANK')}</td>
                    <td className="py-1.5 text-right tabular-nums">{paisa(amt(adv.amount) ?? 0n)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        ) : mode === 'PAYMENT' || mode === 'SETTLEMENT' ? (
          <>
            {mode === 'SETTLEMENT' && (
              <Card className="space-y-3 p-4">
                <p className="text-sm text-subtle">{t('advance.settleHelp')}</p>
                {advances.isLoading ? <Spinner /> : <SettlementPicker advances={openAdvances} value={settle.advanceId} onChange={pickAdvance} outstanding={outstanding} />}
              </Card>
            )}
            <Card className="space-y-4 p-4">
              <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
                <Field required label={`१. ${t('entry.head')}`}>
                  <Combobox
                    // Only this year's programme (heads with a budget) unless the user asks for all heads;
                    // the chosen head always stays in the list.
                    items={(heads.data ?? []).filter((x) => allHeads || !narrowed || x.id === pay.expenseAccountId || x.source === fund.source || parseAmount(x.allocated) !== 0n)}
                    value={pay.expenseAccountId}
                    onChange={(v) => {
                      setPay({ ...pay, expenseAccountId: v });
                      // Each head has its own contingency rate, or none at all.
                      const picked = heads.data?.find((x) => x.id === v);
                      setContRate(contingencyRate(picked));
                      if (!picked?.contingencyBp) setRows((rs) => rs.map((r) => ({ ...r, contingency: false })));
                    }}
                    getKey={(x) => x.id}
                    getLabel={headLabel}
                    placeholder={t('entry.chooseHead')}
                    renderItem={(x) => (
                      <div className="flex justify-between gap-3">
                        <span>{headLabel(x)}</span>
                        <span className={cx('tabular-nums', parseAmount(x.remaining) <= 0n ? 'text-danger' : 'text-subtle')}>
                          {t('entry.budgetLeft')}: {money(x.remaining)}
                        </span>
                      </div>
                    )}
                  />
                  {narrowed && (
                    <label className="mt-1 flex items-center gap-2 text-xs text-subtle">
                      <input type="checkbox" checked={allHeads} onChange={(e) => setAllHeads(e.target.checked)} />
                      {t('entry.showAllHeads')}
                    </label>
                  )}
                </Field>
                {mode === 'PAYMENT' && (
                  <Field required label={t('entry.method')}>
                    <Select value={pay.paymentMethod} onChange={(e) => setPay({ ...pay, paymentMethod: e.target.value })}>
                      <option value="EFT">{t('entry.EFT')}</option>
                      <option value="CHEQUE">{t('entry.CHEQUE')}</option>
                    </Select>
                  </Field>
                )}
              </div>
              {head && (
                <div className="grid grid-cols-2 gap-3 rounded-lg bg-muted p-3 text-sm sm:grid-cols-4">
                  <div>
                    <div className="text-subtle">{t('common.allocated')}</div>
                    <div className="tabular-nums font-medium">{money(head.allocated)}</div>
                  </div>
                  <div>
                    <div className="text-subtle">{t('common.spent')}</div>
                    <div className="tabular-nums font-medium">{money(head.spent)}</div>
                  </div>
                  <div>
                    <div className="text-subtle">{t('common.pending')}</div>
                    <div className="tabular-nums font-medium">{money(head.pending)}</div>
                  </div>
                  <div>
                    <div className="text-subtle">{t('entry.budgetLeft')}</div>
                    <div className={cx('tabular-nums font-semibold', remainingAfter! < 0n ? 'text-danger' : 'text-success')}>{paisa(remainingAfter!)}</div>
                  </div>
                </div>
              )}
              <details className="text-sm">
                <summary className="cursor-pointer text-subtle">
                  {t('voucher.activity')} · {t('voucher.component')} · {t('voucher.source')}
                </summary>
                <div className="mt-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                  {(['activityNo', 'componentNo', 'src1Agency', 'src1Method', 'src2Agency', 'src2Method'] as const).map((k) => (
                    <Field key={k} label={{ activityNo: t('voucher.activity'), componentNo: t('voucher.component'), src1Agency: `${t('voucher.primary')}: ${t('voucher.agency')}`, src1Method: `${t('voucher.primary')}: ${t('voucher.method')}`, src2Agency: `${t('voucher.secondary')}: ${t('voucher.agency')}`, src2Method: `${t('voucher.secondary')}: ${t('voucher.method')}` }[k]}>
                      <Input value={pay[k]} placeholder={k === 'activityNo' ? head?.activityNo : ''} onChange={(e) => setPay({ ...pay, [k]: e.target.value })} />
                    </Field>
                  ))}
                </div>
              </details>
            </Card>

            {rows.map((r, i) => {
              const c = calc(r);
              const p = payeeById(r.payeeId);
              return (
                <Card key={i} className="space-y-4 p-4">
                  <div className="flex items-center justify-between">
                    <div className="font-medium">
                      २. {t(mode === 'SETTLEMENT' ? 'advance.billOf' : 'entry.payee')} {rows.length > 1 && digits(i + 1)}
                    </div>
                    {rows.length > 1 && (
                      <Button type="button" variant="ghost" size="sm" onClick={() => setRows(rows.filter((_, k) => k !== i))}>
                        <Trash2 className="h-4 w-4" /> {t('common.remove')}
                      </Button>
                    )}
                  </div>
                  <div className="grid gap-4 lg:grid-cols-[2fr_1fr_1fr]">
                    <Field required label={t('entry.payee')} hint={p ? `PAN ${digits(p.pan || '—')} · ${p.bankName} ${digits(p.accountNo)}${p.vatRegistered ? ' · VAT' : ''}` : undefined}>
                      <Combobox
                        items={(payees.data ?? []).filter((x) => x.active || x.id === r.payeeId)}
                        onRemove={setRemovingPayee}
                        value={r.payeeId}
                        onChange={(v) => pickPayee(i, v)}
                        getKey={(x) => x.id}
                        getLabel={(x) => `${x.name}${x.pan ? ` (${x.pan})` : ''}`}
                        placeholder={t('entry.choosePayee')}
                        footer={
                          <button type="button" onMouseDown={(e) => (e.preventDefault(), setNewPayeeFor(i))} className="flex w-full items-center gap-2 border-t border-border px-3 py-2 text-sm font-medium text-primary hover:bg-primary-soft">
                            <UserPlus className="h-4 w-4" /> {t('entry.newPayee')}
                          </button>
                        }
                      />
                    </Field>
                    <Field label={t('entry.billNo')}>
                      <Input value={r.billNo} onChange={(e) => setRow(i, { billNo: e.target.value })} />
                    </Field>
                    <Field label={t('entry.billDate')}>
                      <BsDateInput value={r.billDateBs} onChange={(v) => setRow(i, { billDateBs: v })} />
                    </Field>
                  </div>
                  <div className="grid gap-4 lg:grid-cols-[1fr_1fr_2fr]">
                    <Field required label={`३. ${t('entry.bill')}`}>
                      <Input inputMode="decimal" className="text-right text-lg tabular-nums" value={r.gross} invalid={!!r.gross && !amt(r.gross)} onChange={(e) => setRow(i, { gross: e.target.value })} />
                    </Field>
                    <Field required label={t('entry.taxType')}>
                      <Select value={r.taxCode} onChange={(e) => setRow(i, { taxCode: e.target.value })}>
                        {meta.taxRules.filter((tr) => tr.active || tr.code === r.taxCode).map((tr) => (
                          <option key={tr.code} value={tr.code}>
                            {name(tr)} — {digits(tr.rateBp / 100)}%{tr.active ? '' : ` (${t('admin.inactive')})`}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <div className="flex flex-col justify-end gap-2">
                      <label className="flex items-center gap-2">
                        <input type="checkbox" className="h-4 w-4" checked={r.vatIncluded} onChange={(e) => setVat(i, e.target.checked)} />
                        {t('entry.vatIncluded')}
                      </label>
                      {r.vatIncluded && p && !p.vatRegistered && <p className="text-xs text-warn">{t('entry.vatNotRegistered')}</p>}
                      <label className="flex items-center gap-2">
                        <input type="checkbox" className="h-4 w-4" checked={r.override} onChange={(e) => setRow(i, { override: e.target.checked, tdsOverride: c ? formatNepali(c.tds).replace(/,/g, '') : '' })} />
                        {t('entry.overrideTds')}
                      </label>
                      {mode === 'PAYMENT' && usesContingency(fund) && (
                        <div>
                          <label className={cx('flex items-center gap-2', !head?.contingencyBp && !r.contingency && 'text-subtle')}>
                            <input
                              type="checkbox"
                              className="h-4 w-4"
                              checked={r.contingency}
                              disabled={!head?.contingencyBp && !r.contingency}
                              onChange={(e) => {
                                setRow(i, { contingency: e.target.checked });
                                if (!contRate) setContRate(contingencyRate(head));
                              }}
                            />
                            {t('contingency.use')} {(r.contingency ? contRate : contingencyRate(head)) && `(${digits(r.contingency ? contRate : contingencyRate(head))}%)`}
                          </label>
                          {!head?.contingencyBp && !r.contingency && <p className="text-xs text-subtle">{t(head ? 'contingency.notAllowed' : 'contingency.headFirst')}</p>}
                        </div>
                      )}
                    </div>
                  </div>
                  {(r.override || r.taxCode === 'EXEMPT') && (
                    <div className="grid gap-4 sm:grid-cols-[1fr_3fr]">
                      {r.override ? (
                        <Field required label={t('entry.tds')}>
                          <Input inputMode="decimal" className="text-right tabular-nums" value={r.tdsOverride} onChange={(e) => setRow(i, { tdsOverride: e.target.value })} />
                        </Field>
                      ) : (
                        <div />
                      )}
                      <Field required label={t('entry.overrideReason')}>
                        <Input value={r.tdsOverrideReason} invalid={r.tdsOverrideReason.trim().length < 5} onChange={(e) => setRow(i, { tdsOverrideReason: e.target.value })} />
                      </Field>
                    </div>
                  )}
                  {c && (
                    <div className="grid grid-cols-2 gap-3 rounded-lg border border-primary/30 bg-primary-soft p-3 text-sm sm:grid-cols-4">
                      <div>
                        <div className="text-subtle">{t('entry.taxable')}</div>
                        <div className="tabular-nums font-medium">{paisa(c.taxableBase)}</div>
                      </div>
                      <div>
                        <div className="text-subtle">{t('entry.vat')}</div>
                        <div className="tabular-nums font-medium">{paisa(c.vat)}</div>
                      </div>
                      <div>
                        <div className="text-subtle">{t('entry.tds')}</div>
                        <div className="tabular-nums font-semibold">{paisa(c.tds)}</div>
                      </div>
                      <div>
                        <div className="text-subtle">{t('entry.net')}</div>
                        <div className="tabular-nums text-base font-bold text-primary">{paisa(c.net)}</div>
                      </div>
                    </div>
                  )}
                </Card>
              );
            })}
            <Button type="button" variant="secondary" onClick={() => setRows([...rows, emptyPay()])}>
              <Plus className="h-4 w-4" /> {t(mode === 'SETTLEMENT' ? 'advance.addBill' : 'entry.addPayee')}
            </Button>

            {mode === 'SETTLEMENT' && (
              <Card className="space-y-4 p-4">
                <div className="max-w-sm">
                  <Field label={t('advance.returned')} hint={t('advance.returnedHint')}>
                    <Input inputMode="decimal" className="text-right tabular-nums" value={settle.returned} onChange={(e) => setSettle({ ...settle, returned: e.target.value })} />
                  </Field>
                </div>
                {chosenAdvance && (totals.gross > 0n || returned > 0n) && <SettlementSummary gross={totals.gross} tds={totals.tds} returned={returned} outstanding={outstanding} />}
              </Card>
            )}

            {counted && (
              <Card className="p-4">
                <ContingencySection rate={contRate} onRate={setContRate} base={contingency.base} amount={contingency.contingency} expense={expense} />
              </Card>
            )}

            {h.type === 'NORMAL' && (mode === 'PAYMENT' || totals.tds > 0n) && (
              <Card className="p-4">
                {correcting ? <p className="text-sm text-subtle">{t('correct.taxHelp')}</p> : <TaxDepositSection value={deposit.value} onChange={deposit.change} tds={totals.tds} paymentDate={h.dateBs} />}
              </Card>
            )}

            {mode === 'PAYMENT' && (
            <Card className={cx('grid gap-3 p-4 text-center', contBp ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3')}>
              <div>
                <div className="text-sm text-subtle">{t('voucher.debit')} ({t('entry.head')})</div>
                <div className="text-lg font-semibold tabular-nums">{paisa(expense)}</div>
              </div>
              {contBp > 0 && (
                <div>
                  <div className="text-sm text-subtle">{t('contingency.title')}</div>
                  <div className="text-lg font-semibold tabular-nums">{paisa(contingency.contingency)}</div>
                </div>
              )}
              <div>
                <div className="text-sm text-subtle">{t('entry.tds')}</div>
                <div className="text-lg font-semibold tabular-nums">{paisa(totals.tds)}</div>
              </div>
              <div>
                <div className="text-sm text-subtle">{t('entry.net')}</div>
                <div className="text-lg font-bold tabular-nums text-primary">{paisa(totals.net)}</div>
              </div>
            </Card>
            )}
          </>
        ) : (
          <Card className="overflow-x-auto p-4 xl:overflow-visible">
            <table className="w-full min-w-[1100px] text-sm">
              <thead className="text-left text-subtle">
                <tr>
                  <th className="w-20 pb-2">{t('voucher.drcr')}</th>
                  <th className="pb-2">{t('entry.account')}</th>
                  <th className="w-24 pb-2">{t('voucher.activity')}</th>
                  <th className="w-24 pb-2">{t('voucher.component')}</th>
                  <th className="w-28 pb-2">{t('voucher.agency')} १</th>
                  <th className="w-28 pb-2">{t('voucher.method')} १</th>
                  <th className="w-28 pb-2">{t('voucher.agency')} २</th>
                  <th className="w-28 pb-2">{t('voucher.method')} २</th>
                  <th className="w-40 pb-2 text-right">{t('common.amount')}</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={i} className="align-top">
                    <td className="py-1 pr-2">
                      <Select value={l.side} onChange={(e) => setLine(i, { side: e.target.value as 'DR' | 'CR' })}>
                        <option value="DR">{t('side.DR')}</option>
                        <option value="CR">{t('side.CR')}</option>
                      </Select>
                    </td>
                    <td className="py-1 pr-2">
                      <Combobox items={manualAccounts} value={l.accountId} onChange={(v) => setLine(i, { accountId: v })} getKey={(a) => a.id} getLabel={accLabel} placeholder={t('entry.chooseHead')}
                        renderItem={(a) => (
                          <div className="flex flex-wrap justify-between gap-x-3">
                            <span>{accLabel(a)}</span>
                            {moneyTag(a)}
                          </div>
                        )}
                      />
                      {manualAccounts.filter((a) => a.id === l.accountId).map((a) => (
                        <div key={a.id} className="mt-1 text-xs">{moneyTag(a)}</div>
                      ))}
                    </td>
                    {(['activityNo', 'componentNo', 'src1Agency', 'src1Method', 'src2Agency', 'src2Method'] as const).map((k) => (
                      <td key={k} className="py-1 pr-2">
                        <Input value={l[k]} onChange={(e) => setLine(i, { [k]: e.target.value })} />
                      </td>
                    ))}
                    <td className="py-1 pr-2">
                      <Input inputMode="decimal" className="text-right tabular-nums" value={l.amount} invalid={!!l.amount && !amt(l.amount)} onChange={(e) => setLine(i, { amount: e.target.value })} />
                    </td>
                    <td className="py-1">
                      {lines.length > 2 && (
                        <button type="button" className="p-2 text-subtle hover:text-danger" onClick={() => setLines(lines.filter((_, k) => k !== i))}>
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="font-semibold">
                  <td colSpan={8} className="pt-3 text-right">
                    {t('voucher.debit')} {paisa(manualTotals.dr)} · {t('voucher.credit')} {paisa(manualTotals.cr)}
                  </td>
                  <td className={cx('pt-3 text-right tabular-nums', manualTotals.dr === manualTotals.cr ? 'text-success' : 'text-danger')}>
                    {manualTotals.dr === manualTotals.cr ? `✓ ${t('entry.balanced')}` : `${t('entry.difference')} ${paisa(manualTotals.dr - manualTotals.cr)}`}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
            <Button type="button" variant="secondary" size="sm" className="mt-2" onClick={() => setLines([...lines, emptyLine('DR')])}>
              <Plus className="h-4 w-4" /> {t('entry.addLine')}
            </Button>
          </Card>
        )}

        <Card className="p-4">
          <Field required label={t('voucher.narration')}>
            <Textarea value={h.narration} onChange={(e) => setH({ ...h, narration: e.target.value })} />
          </Field>
        </Card>

        {!!err && <ErrorBox error={err} />}
        {warn && (
          <div className="space-y-2">
            <ErrorBox error={warn} tone="warn" />
            <Button type="button" variant="secondary" onClick={() => run(lastAction, true)}>
              {t(warn.issues.some((x) => x.code === 'ADVANCE_UNSETTLED') ? 'advance.giveAnyway' : 'entry.duplicateConfirm')}
            </Button>
          </div>
        )}

        <div className="no-print sticky bottom-0 -mx-4 flex flex-wrap justify-end gap-2 border-t border-border bg-bg/95 px-4 py-3 backdrop-blur">
          <Button type="button" variant="secondary" busy={busy === 'preview'} onClick={() => act('preview')}>
            <Eye className="h-4 w-4" /> {t('common.preview')}
          </Button>
          {correcting ? (
            <Button type="button" onClick={() => setCorrectOpen(true)}>
              <Save className="h-4 w-4" /> {t('correct.save')}
            </Button>
          ) : (
            <>
              <Button type="button" variant="secondary" busy={busy === 'save'} onClick={() => act('save')}>
                <Save className="h-4 w-4" /> {t('common.saveDraft')}
              </Button>
              <Button type="button" busy={busy === 'submit'} onClick={() => act('submit')}>
                <CheckCircle2 className="h-4 w-4" /> {t('common.saveFinal')}
              </Button>
            </>
          )}
        </div>
      </form>

      <Modal open={!!preview} onClose={() => setPreview(null)} title={t('entry.previewTitle')} wide>
        {preview && <Form203 v={preview} />}
      </Modal>
      {correcting && <CorrectDialog open={correctOpen} onClose={() => setCorrectOpen(false)} id={id!} version={version} body={body} back={`${base}/vouchers/${id}`} />}
      <RemovePayee payee={removingPayee} onClose={() => setRemovingPayee(null)} onRemoved={(id) => setRows((rs) => rs.map((r) => (r.payeeId === id ? { ...r, payeeId: null } : r)))} />
      <Modal open={newPayeeFor !== null} onClose={() => setNewPayeeFor(null)} title={t('entry.newPayee')}>
        <PayeeForm
          onSaved={(p) => {
            qc.setQueryData<Payee[]>(['payees'], (old) => [...(old ?? []).filter((x) => x.id !== p.id), p]);
            if (newPayeeFor === -1) setAdv((a) => ({ ...a, payeeId: p.id, method: p.accountNo ? 'EFT' : 'CHEQUE' }));
            else if (newPayeeFor !== null) pickPayee(newPayeeFor, p.id, p);
            setNewPayeeFor(null);
          }}
        />
      </Modal>
    </div>
  );
}

