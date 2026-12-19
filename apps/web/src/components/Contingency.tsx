import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { toLatinDigits } from '@pa/core';
import { patch } from '../lib/api';
import { useFmt } from '../lib/prefs';
import type { BudgetHead, Fund } from '../lib/types';
import { cx, ErrorBox, Field, Input } from './ui';

/** The office uses contingency only on its own capital works. */
export const usesContingency = (fund?: Pick<Fund, 'source' | 'nature'>) => fund?.source === 'INTERNAL' && fund.nature === 'CAPITAL';
/** 4%: what the office's own vouchers use. Each head, and each voucher, may have another. */
export const DEFAULT_CONTINGENCY_BP = 400;

/** "4", "४.५" → basis points; null if it is not a percentage between 0.01 and 50. */
export function percentToBp(s: string): number | null {
  const n = Math.round(Number(toLatinDigits(s).trim() || NaN) * 100);
  return Number.isFinite(n) && n >= 1 && n <= 5000 ? n : null;
}

/** Settings → budget: may this head use contingency, and at what rate. Saved at once. */
export function ContingencySetting({ head }: { head: BudgetHead }) {
  const { t } = useTranslation();
  const { name } = useFmt();
  const qc = useQueryClient();
  const saved = head.contingencyBp ?? null;
  const [rate, setRate] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => setRate(saved === null ? '' : String(saved / 100)), [saved]);
  const save = async (contingencyBp: number | null) => {
    if (contingencyBp === saved) return;
    setBusy(true);
    setErr(null);
    try {
      await patch(`/accounts/${head.id}`, { contingencyBp });
      await qc.invalidateQueries({ queryKey: ['budget-position'] });
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  // Leaving the box saves the rate; something that is not a percentage goes back to the saved one.
  const commit = () => {
    const bp = percentToBp(rate);
    if (bp === null) setRate(saved === null ? '' : String(saved / 100));
    else save(bp);
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 whitespace-nowrap">
        <input type="checkbox" className="h-4 w-4" aria-label={`${t('contingency.title')}: ${name(head)}`} checked={saved !== null} disabled={busy} onChange={(e) => save(e.target.checked ? DEFAULT_CONTINGENCY_BP : null)} />
        {saved !== null && (
          <>
            <input
              className="h-8 w-16 rounded-md border border-border bg-surface px-2 text-right tabular-nums"
              inputMode="decimal"
              aria-label={`${t('contingency.rate')}: ${name(head)}`}
              value={rate}
              disabled={busy}
              onChange={(e) => setRate(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), e.currentTarget.blur())}
            />
            %
          </>
        )}
      </div>
      <ErrorBox error={err} />
    </div>
  );
}

/** The choice on one voucher. */
export interface ContingencyChoice { on: boolean; rate: string }
export const contingencyFor = (head?: BudgetHead): ContingencyChoice => ({ on: !!head?.contingencyBp, rate: head?.contingencyBp ? String(head.contingencyBp / 100) : '' });

/**
 * कन्टिन्जेन्सी: kept back from the head on top of the bill, as a percentage of the cost without VAT.
 * Dr expense (bill + contingency) / Cr contingency; it stays in the bank until spent on the work.
 */
export function ContingencySection({ value, onChange, base, amount, expense }: { value: ContingencyChoice; onChange: (v: ContingencyChoice) => void; base: bigint; amount: bigint; expense: bigint }) {
  const { t } = useTranslation();
  const { paisa } = useFmt();
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">{t('contingency.title')}</span>
        <span className="text-sm text-subtle">
          {t('contingency.title')}: <b className="tabular-nums text-fg">{paisa(amount)}</b>
        </span>
      </div>
      <label className="flex items-center gap-2">
        <input type="checkbox" className="h-4 w-4" checked={value.on} onChange={(e) => onChange({ ...value, on: e.target.checked })} />
        {t('contingency.use')}
      </label>
      {value.on && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field required label={t('contingency.rate')}>
              <Input inputMode="decimal" className="text-right" invalid={percentToBp(value.rate) === null} value={value.rate} onChange={(e) => onChange({ ...value, rate: e.target.value })} />
            </Field>
            <Field label={t('contingency.base')}>
              <div className="py-2 text-right tabular-nums">{paisa(base)}</div>
            </Field>
          </div>
          <table className="w-full max-w-lg text-sm">
            <tbody>
              {([['dr', t('ledger.kind.EXPENSE'), expense], ['cr', t('contingency.title'), amount]] as const).map(([s, label, v]) => (
                <tr key={s} className={cx('border-t border-border', s === 'cr' && 'border-b')}>
                  <td className="w-12 py-1.5">{t(`ledger.${s}`)}</td>
                  <td className="py-1.5">{label}</td>
                  <td className="py-1.5 text-right tabular-nums">{paisa(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-subtle">{t('contingency.help')}</p>
        </>
      )}
    </div>
  );
}
