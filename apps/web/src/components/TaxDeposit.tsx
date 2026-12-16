import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFmt } from '../lib/prefs';
import { useSession } from '../lib/session';
import { BsDateInput } from './BsDateInput';
import { cx, Field, Input } from './ui';

/** The user's choice to deposit the withheld TDS together with the payment. dateBs '' = same day as the payment. */
export interface TaxDepositChoice { on: boolean; dateBs: string; eftRef: string }

const KEY = 'pa.taxDeposit';
/** Starts as the user last left it: an office that always deposits at once ticks it only the first time. */
export function useTaxDeposit(initial?: TaxDepositChoice) {
  const [value, set] = useState<TaxDepositChoice>(() => {
    if (initial) return initial;
    let on = false;
    try {
      on = localStorage.getItem(KEY) === '1';
    } catch {
      /* storage blocked: start unticked */
    }
    return { on, dateBs: '', eftRef: '' };
  });
  const change = (v: TaxDepositChoice) => {
    try {
      localStorage.setItem(KEY, v.on ? '1' : '0');
    } catch {
      /* storage blocked: the choice still applies now */
    }
    set(v);
  };
  /** What the server needs when finalising; nothing when unticked or no tax is withheld. */
  const body = (tds: bigint, paymentDate: string) => (value.on && tds > 0n ? { taxDeposit: { dateBs: value.dateBs || paymentDate, eftRef: value.eftRef } } : {});
  return { value, change, body };
}

/**
 * कर जम्मा: deposits the TDS withheld by a payment with a second voucher (next number),
 * Dr TDS payable / Cr bank. It appears as its own row in the bank-cash book.
 */
export function TaxDepositSection({ value, onChange, tds, paymentDate }: { value: TaxDepositChoice; onChange: (v: TaxDepositChoice) => void; tds: bigint; paymentDate: string }) {
  const { t } = useTranslation();
  const { fy } = useSession();
  const { paisa } = useFmt();
  const none = tds <= 0n;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">{t('taxDeposit.title')}</span>
        <span className="text-sm text-subtle">
          {t('entry.tds')}: <b className="tabular-nums text-fg">{paisa(tds)}</b>
        </span>
      </div>
      {none ? (
        <p className="text-sm text-subtle">{t('taxDeposit.none')}</p>
      ) : (
        <>
          <label className="flex items-center gap-2">
            <input type="checkbox" className="h-4 w-4" checked={value.on} onChange={(e) => onChange({ ...value, on: e.target.checked })} />
            {t('taxDeposit.now')}
          </label>
          {value.on ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field required label={t('taxDeposit.date')}>
                  <BsDateInput value={value.dateBs || paymentDate} onChange={(dateBs) => onChange({ ...value, dateBs })} min={paymentDate} max={fy?.endBs} />
                </Field>
                <Field label={t('tds.eftRef')}>
                  <Input value={value.eftRef} onChange={(e) => onChange({ ...value, eftRef: e.target.value })} />
                </Field>
              </div>
              <table className="w-full max-w-lg text-sm">
                <tbody>
                  {(['dr', 'cr'] as const).map((s) => (
                    <tr key={s} className={cx('border-t border-border', s === 'cr' && 'border-b')}>
                      <td className="w-12 py-1.5">{t(`ledger.${s}`)}</td>
                      <td className="py-1.5">{t(s === 'dr' ? 'ledger.kind.TDS_PAYABLE' : 'ledger.kind.BANK')}</td>
                      <td className="py-1.5 text-right tabular-nums">{paisa(tds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-xs text-subtle">{t('taxDeposit.help')}</p>
            </>
          ) : (
            <p className="text-xs text-subtle">{t('taxDeposit.later')}</p>
          )}
        </>
      )}
    </div>
  );
}
