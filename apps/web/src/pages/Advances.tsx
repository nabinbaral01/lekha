import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { HandCoins, Printer, Undo2 } from 'lucide-react';
import { parseAmount } from '@pa/core';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import { FundCrumb, useFund } from '../components/Layout';
import { overdueDays, useAdvances } from '../components/Advance';
import { Button, Card, cx, ErrorBox, PageTitle, Spinner } from '../components/ui';
import { PrintFooter, ReportHeader } from './Reports';

/** पेस्की: who holds how much of the office's money, since when, and what has been settled. */
export function AdvancesPage() {
  const { t } = useTranslation();
  const nav = useNavigate();
  const { fund, base } = useFund();
  const { can } = useSession();
  const { digits, money, paisa, name } = useFmt();
  const [all, setAll] = useState(false);
  const q = useAdvances(fund.id);
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Spinner />;
  const list = q.data.advances;
  const open = list.filter((a) => parseAmount(a.outstanding) > 0n);
  const late = open.filter((a) => overdueDays(a) > 0);
  const shown = all ? list : open;
  const sum = (rows: typeof list, k: 'amount' | 'settled' | 'outstanding') => rows.reduce((s, a) => s + parseAmount(a[k]), 0n);
  const unnamed = parseAmount(q.data.unnamed);
  return (
    <div>
      <FundCrumb page={t('nav.advance')} />
      <PageTitle
        actions={
          <>
            {can.write && (
              <Button onClick={() => nav(`${base}/vouchers/new?mode=ADVANCE`)}>
                <HandCoins className="h-4 w-4" /> {t('advance.give')}
              </Button>
            )}
            <Button variant="secondary" onClick={() => window.print()}>
              <Printer className="h-4 w-4" /> {t('common.print')}
            </Button>
          </>
        }
      >
        {t('nav.advance')} — {name(fund)}
      </PageTitle>
      <div className="no-print mb-4 grid gap-3 sm:grid-cols-3">
        {([[t('advance.left'), sum(open, 'outstanding'), open.length, ''], [t('advance.overdue'), sum(late, 'outstanding'), late.length, late.length ? 'text-danger' : ''], [t('advance.settledTotal'), sum(list, 'settled'), null, 'text-success']] as const).map(([k, v, n, c]) => (
          <Card key={k} className="p-4">
            <div className="text-sm text-subtle">
              {k} {n !== null && `(${digits(n)})`}
            </div>
            <div className={cx('text-lg font-semibold tabular-nums', c)}>रु. {paisa(v)}</div>
          </Card>
        ))}
      </div>
      <label className="no-print mb-3 flex items-center gap-2 text-sm">
        <input type="checkbox" className="h-4 w-4" checked={all} onChange={(e) => setAll(e.target.checked)} /> {t('advance.showSettled')}
      </label>
      <Card className="print-sheet landscape p-4">
        <ReportHeader title={t('advance.register')} sub={name(fund)} />
        <div className="overflow-x-auto">
          <table className="form-table w-full min-w-[1000px]">
            <thead>
              <tr>
                <th>{t('voucher.number')}</th>
                <th>{t('common.date')}</th>
                <th>{t('advance.holder')}</th>
                <th>{t('advance.purpose')}</th>
                <th>{t('advance.due')}</th>
                <th>{t('advance.given')}</th>
                <th>{t('cashBook.settled')}</th>
                <th>{t('advance.left')}</th>
                {can.write && <th className="no-print" />}
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => {
                const days = overdueDays(a);
                return (
                  <tr key={a.id}>
                    <td className="text-center">
                      <Link className="text-primary hover:underline print:text-inherit" to={`${base}/vouchers/${a.id}`}>
                        {digits(a.number)}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap">{digits(a.dateBs)}</td>
                    <td className="font-medium">{a.name}</td>
                    <td>
                      {a.narration}
                      {a.head && <div className="text-xs text-subtle print:text-inherit">{name(a.head)}</div>}
                    </td>
                    <td className="whitespace-nowrap">
                      {a.dueBs ? digits(a.dueBs) : '—'}
                      {days > 0 && <div className="text-xs font-medium text-danger">{t('advance.lateBy', { n: digits(days) })}</div>}
                    </td>
                    <td className="num">{money(a.amount)}</td>
                    <td className="num">
                      {a.settlements.map((s) => (
                        <div key={s.id}>
                          <Link className="mr-2 text-xs text-primary hover:underline print:text-inherit" to={`${base}/vouchers/${s.id}`}>
                            {t('voucher.number')} {digits(s.number)}
                          </Link>
                          {money(s.amount)}
                        </div>
                      ))}
                    </td>
                    <td className={cx('num font-semibold', parseAmount(a.outstanding) > 0n ? '' : 'text-success')}>{money(a.outstanding)}</td>
                    {can.write && (
                      <td className="no-print text-center">
                        {parseAmount(a.outstanding) > 0n && (
                          <Button size="sm" variant="secondary" onClick={() => nav(`${base}/vouchers/new?mode=SETTLEMENT&advance=${a.id}`)}>
                            <Undo2 className="h-4 w-4" /> {t('advance.settle')}
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
              {!shown.length && (
                <tr>
                  <td colSpan={can.write ? 9 : 8} className="py-6 text-center text-subtle">
                    {t('advance.noneOpen')}
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr className="total-row">
                <td colSpan={5}>{t('common.total')}</td>
                <td className="num">{paisa(sum(shown, 'amount'))}</td>
                <td className="num">{paisa(sum(shown, 'settled'))}</td>
                <td className="num">{paisa(sum(shown, 'outstanding'))}</td>
                {can.write && <td className="no-print" />}
              </tr>
            </tfoot>
          </table>
        </div>
        {unnamed !== 0n && <p className="mt-3 text-sm text-warn">{t('advance.unnamed', { amount: paisa(unnamed) })}</p>}
        <PrintFooter />
      </Card>
    </div>
  );
}
