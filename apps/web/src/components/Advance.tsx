import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { diffBsDays, settleAdvance, todayBs } from '@pa/core';
import { api } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import type { Money } from '../lib/types';
import { cx, Field, Select } from './ui';

export interface AdvanceRow {
  id: string; number: number; dateBs: string; dueBs: string; narration: string; payeeId: string | null; name: string; amount: Money; settled: Money; outstanding: Money;
  head: { id: string; code: string; activityNo: string; nameNe: string; nameEn: string } | null;
  settlements: { id: string; number: number; dateBs: string; amount: Money }[];
}

export function useAdvances(fundId: string, enabled = true) {
  const { fy } = useSession();
  return useQuery({ queryKey: ['advances', fundId, fy?.id], queryFn: () => api<{ advances: AdvanceRow[]; unnamed: Money }>(`/funds/${fundId}/advances?fy=${fy!.id}`), enabled: enabled && !!fy });
}

/** Days past the date by which it had to be settled; 0 if there is none or it is settled. */
export const overdueDays = (a: AdvanceRow) => (a.dueBs && Number(a.outstanding) > 0 ? Math.max(0, diffBsDays(a.dueBs, todayBs())) : 0);

/** The result of a settlement, or null while the returned amount does not fit. */
export function settlementOf(x: { gross: bigint; tds: bigint; returned: bigint; outstanding: bigint }) {
  try {
    return settleAdvance(x);
  } catch {
    return null;
  }
}

/** Which advance is being settled, with what is still with the person. */
export function SettlementPicker({ advances, value, onChange, outstanding }: { advances: AdvanceRow[]; value: string; onChange: (a: AdvanceRow | undefined) => void; outstanding: bigint }) {
  const { t } = useTranslation();
  const { digits, money, paisa } = useFmt();
  const a = advances.find((x) => x.id === value);
  return (
    <div className="space-y-3">
      <Field required label={t('advance.which')} hint={advances.length ? undefined : t('advance.noneOpen')}>
        <Select value={value} onChange={(e) => onChange(advances.find((x) => x.id === e.target.value))}>
          <option value="">—</option>
          {advances.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name} · {t('voucher.number')} {digits(x.number)} · {digits(x.dateBs)} · {t('advance.left')} {money(x.outstanding)}
            </option>
          ))}
        </Select>
      </Field>
      {a && (
        <div className="grid grid-cols-2 gap-3 rounded-lg bg-muted p-3 text-sm sm:grid-cols-4">
          {([[t('advance.holder'), a.name], [t('advance.given'), money(a.amount)], [t('advance.left'), paisa(outstanding)], [t('advance.due'), a.dueBs ? digits(a.dueBs) : '—']] as const).map(([k, v], i) => (
            <div key={k}>
              <div className="text-subtle">{k}</div>
              <div className={cx('font-medium tabular-nums', i === 2 && 'font-semibold text-primary', i === 3 && overdueDays(a) > 0 && 'text-danger')}>{v}</div>
            </div>
          ))}
          <div className="col-span-2 text-subtle sm:col-span-4">{a.narration}</div>
        </div>
      )}
    </div>
  );
}

/** What this settlement does, in words and figures, before it is saved. */
export function SettlementSummary({ gross, tds, returned, outstanding }: { gross: bigint; tds: bigint; returned: bigint; outstanding: bigint }) {
  const { t } = useTranslation();
  const { paisa } = useFmt();
  const r = settlementOf({ gross, tds, returned, outstanding });
  if (!r) return <p className="text-sm text-danger">{t('errors.ADVANCE_RETURN_TOO_MUCH')}</p>;
  const cells: [string, bigint, string][] = [
    [t('advance.bills'), gross, ''],
    [t('entry.tds'), tds, ''],
    [t('advance.settles'), r.settled, 'text-primary'],
    r.extra > 0n ? [t('advance.extra'), r.extra, 'text-danger'] : [t('advance.after'), r.left, r.left > 0n ? 'text-warn' : 'text-success'],
  ];
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 text-center sm:grid-cols-4">
        {cells.map(([k, v, c]) => (
          <div key={k}>
            <div className="text-sm text-subtle">{k}</div>
            <div className={cx('text-lg font-semibold tabular-nums', c)}>{paisa(v)}</div>
          </div>
        ))}
      </div>
      <p className="text-center text-xs text-subtle">{t(r.extra > 0n ? 'advance.extraHelp' : r.left > 0n ? 'advance.leftHelp' : 'advance.doneHelp')}</p>
    </div>
  );
}
