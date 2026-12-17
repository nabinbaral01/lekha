import { ReactNode, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Printer } from 'lucide-react';
import { parseAmount } from '@pa/core';
import { api } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import type { Money } from '../lib/types';
import { Breadcrumb, FundCrumb, useFund } from '../components/Layout';
import { HeadNames, type HeadName } from '../components/HeadNames';
import { Button, Card, cx, Empty, ErrorBox, Field, PageTitle, Select, Spinner } from '../components/ui';
import { logPrint, PrintFooter, RangeFilter, range, ReportHeader } from './Reports';

interface LedgerAccount { id: string; kind: string; code: string; activityNo: string; nameNe: string; nameEn: string }
type FundRef = { source: string; nature: string };
interface LedgerEntry {
  lineId: string; voucherId: string; number: number; dateBs: string; heads: HeadName[]; narration: string; voucherType: string; fund: FundRef;
  activityNo: string; debit: Money; credit: Money; balance: Money;
}
interface LedgerData {
  ledgers: { account: LedgerAccount; opening: Money; entries: LedgerEntry[]; totals: { debit: Money; credit: Money }; closing: Money }[];
  totals: { debit: Money; credit: Money };
}
type TbCols = { openDr: Money; openCr: Money; debit: Money; credit: Money; closeDr: Money; closeCr: Money };
interface TbData {
  rows: (TbCols & { sn: number; accountId: string; kind: string; code: string; activityNo: string; nameNe: string; nameEn: string })[];
  accumulated: TbCols | null;
  totals: TbCols;
  balanced: boolean;
}

const fundPath = (f: FundRef) => `/f/${f.source.toLowerCase()}/${f.nature.toLowerCase()}`;

/** Balance with its side: "1,000.00 डे." / "500.00 क्रे.". */
function useBal() {
  const { t } = useTranslation();
  const { money } = useFmt();
  return (m: Money) => {
    const n = parseAmount(m);
    if (n === 0n) return money('0');
    return `${money(n < 0n ? m.replace('-', '') : m)} ${n < 0n ? t('ledger.cr') : t('ledger.dr')}`;
  };
}

function AccountLabel({ a }: { a: Pick<LedgerAccount, 'code' | 'activityNo' | 'nameNe' | 'nameEn' | 'kind'> }) {
  const { t } = useTranslation();
  const { digits, name } = useFmt();
  return (
    <>
      {a.code && <span className="font-mono">{digits(a.code)}</span>}
      {a.activityNo && <span className="text-subtle"> / {digits(a.activityNo)}</span>} {name(a)}{' '}
      <span className="text-xs font-normal text-subtle">({t(`ledger.kind.${a.kind}`)})</span>
    </>
  );
}

/** साधारण खाता: every approved voucher line, account by account, with running balance. fundId undefined = all funds. */
export function GeneralLedgerView({ fundId, title, crumb }: { fundId?: string; title: ReactNode; crumb: ReactNode }) {
  const { t } = useTranslation();
  const { fy } = useSession();
  const { money, digits, name } = useFmt();
  const bal = useBal();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [account, setAccount] = useState('');
  const q = useQuery({
    queryKey: ['general-ledger', fundId ?? 'all', fy?.id, from, to],
    queryFn: () => api<LedgerData>(`/reports/general-ledger${fundId ? `/${fundId}` : ''}?fy=${fy!.id}${range(from, to)}`),
    enabled: !!fy,
  });
  const z = (m: Money) => (parseAmount(m) === 0n ? '' : money(m));
  const shown = q.data?.ledgers.filter((l) => !account || l.account.id === account) ?? [];
  return (
    <div>
      {crumb}
      <PageTitle actions={<Button variant="secondary" onClick={() => logPrint('GeneralLedger', fundId ?? 'all')}><Printer className="h-4 w-4" /> {t('common.print')}</Button>}>{title}</PageTitle>
      <div className="no-print flex flex-wrap items-end gap-3">
        <RangeFilter from={from} to={to} setFrom={setFrom} setTo={setTo} />
        <Field label={t('ledger.account')} className="mb-4 w-80">
          <Select value={account} onChange={(e) => setAccount(e.target.value)}>
            <option value="">{t('ledger.allAccounts')}</option>
            {q.data?.ledgers.map((l) => (
              <option key={l.account.id} value={l.account.id}>
                {digits(l.account.code)} {l.account.activityNo && `/${digits(l.account.activityNo)}`} {name(l.account)}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        q.data && (
          <Card className="print-sheet overflow-x-auto p-4 text-[13px] print:text-[9.5px]">
            <ReportHeader title={t('ledger.glTitle')} sub={title} />
            {!shown.length && <Empty />}
            {shown.map((l) => (
              <section key={l.account.id} className="mb-6 break-inside-avoid-page">
                <h3 className="mb-1 font-semibold">
                  <AccountLabel a={l.account} />
                </h3>
                <table className="form-table min-w-[1060px]">
                  <thead>
                    <tr>
                      <th className="w-28">{t('common.date')}</th>
                      <th className="w-24">{t('voucher.number')}</th>
                      <th className="min-w-[180px]">{t('voucher.heads')}</th>
                      <th className="min-w-[260px]">{t('cashBook.desc')}</th>
                      <th className="w-36">{t('cashBook.debit')}</th>
                      <th className="w-36">{t('cashBook.credit')}</th>
                      <th className="w-40">{t('cashBook.balance')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="font-semibold">
                      <td />
                      <td />
                      <td />
                      <td>{t('cashBook.opening')}</td>
                      <td />
                      <td />
                      <td className="num">{bal(l.opening)}</td>
                    </tr>
                    {l.entries.map((e) => (
                      <tr key={e.lineId}>
                        <td className="whitespace-nowrap">{digits(e.dateBs)}</td>
                        <td className="text-center">
                          <Link className="text-primary hover:underline print:text-inherit" to={`${fundPath(e.fund)}/vouchers/${e.voucherId}`}>
                            {digits(e.number)}
                          </Link>
                          {!fundId && <span className="block text-[10px] text-subtle">{t(`nav.${e.fund.source}`)}/{t(`nav.${e.fund.nature}`).split(' ')[0]}</span>}
                        </td>
                        <td><HeadNames heads={e.heads} /></td>
                        <td>{e.narration}</td>
                        <td className="num">{z(e.debit)}</td>
                        <td className="num">{z(e.credit)}</td>
                        <td className="num">{bal(e.balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="total-row">
                      <td colSpan={4}>{t('common.total')}</td>
                      <td className="num">{money(l.totals.debit)}</td>
                      <td className="num">{money(l.totals.credit)}</td>
                      <td className="num">{bal(l.closing)}</td>
                    </tr>
                  </tfoot>
                </table>
              </section>
            ))}
            {!account && shown.length > 0 && (
              <div className="mt-2 flex justify-end gap-6 font-semibold">
                <span>
                  {t('ledger.grandTotal')} — {t('cashBook.debit')}: {money(q.data.totals.debit)}
                </span>
                <span>
                  {t('cashBook.credit')}: {money(q.data.totals.credit)}
                </span>
              </div>
            )}
          </Card>
        )
      )}
      <PrintFooter />
    </div>
  );
}

/** परीक्षण मौज्दात: opening, period movement and closing balance of every account. */
export function TrialBalanceView({ fundId, title, crumb }: { fundId?: string; title: ReactNode; crumb: ReactNode }) {
  const { t } = useTranslation();
  const { fy } = useSession();
  const { money, digits } = useFmt();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const q = useQuery({
    queryKey: ['trial-balance', fundId ?? 'all', fy?.id, from, to],
    queryFn: () => api<TbData>(`/reports/trial-balance${fundId ? `/${fundId}` : ''}?fy=${fy!.id}${range(from, to)}`),
    enabled: !!fy,
  });
  const z = (m: Money) => (parseAmount(m) === 0n ? '' : money(m));
  const cells = (c: TbCols) => (
    <>
      <td className="num">{z(c.openDr)}</td>
      <td className="num">{z(c.openCr)}</td>
      <td className="num">{z(c.debit)}</td>
      <td className="num">{z(c.credit)}</td>
      <td className="num">{z(c.closeDr)}</td>
      <td className="num">{z(c.closeCr)}</td>
    </>
  );
  return (
    <div>
      {crumb}
      <PageTitle actions={<Button variant="secondary" onClick={() => logPrint('TrialBalance', fundId ?? 'all')}><Printer className="h-4 w-4" /> {t('common.print')}</Button>}>{title}</PageTitle>
      <RangeFilter from={from} to={to} setFrom={setFrom} setTo={setTo} />
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        q.data && (
          <Card className="print-sheet overflow-x-auto p-4 text-[13px] print:text-[9.5px]">
            <ReportHeader title={t('ledger.tbTitle')} sub={title} />
            <div className={cx('no-print mb-3 flex items-center gap-2 text-sm font-medium', q.data.balanced ? 'text-success' : 'text-danger')}>
              {q.data.balanced ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
              {q.data.balanced ? t('ledger.balanced') : t('ledger.notBalanced')}
            </div>
            <table className="form-table min-w-[1000px]">
              <thead>
                <tr>
                  <th rowSpan={2} className="w-12">{t('ledger.sn')}</th>
                  <th rowSpan={2} className="min-w-[260px]">{t('ledger.account')}</th>
                  <th colSpan={2}>{t('ledger.opening')}</th>
                  <th colSpan={2}>{t('ledger.period')}</th>
                  <th colSpan={2}>{t('ledger.closing')}</th>
                </tr>
                <tr>
                  {[0, 1, 2].map((i) => [<th key={`d${i}`}>{t('cashBook.debit')}</th>, <th key={`c${i}`}>{t('cashBook.credit')}</th>])}
                </tr>
              </thead>
              <tbody>
                {q.data.rows.map((r) => (
                  <tr key={r.accountId}>
                    <td className="text-center">{digits(r.sn)}</td>
                    <td>
                      <AccountLabel a={r} />
                    </td>
                    {cells(r)}
                  </tr>
                ))}
                {q.data.accumulated && (
                  <tr>
                    <td className="text-center">{digits(q.data.rows.length + 1)}</td>
                    <td>{t('ledger.accumulated')}</td>
                    {cells(q.data.accumulated)}
                  </tr>
                )}
                {!q.data.rows.length && (
                  <tr>
                    <td colSpan={8}>
                      <Empty />
                    </td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                <tr className="total-row">
                  <td colSpan={2}>{t('common.total')}</td>
                  <td className="num">{money(q.data.totals.openDr)}</td>
                  <td className="num">{money(q.data.totals.openCr)}</td>
                  <td className="num">{money(q.data.totals.debit)}</td>
                  <td className="num">{money(q.data.totals.credit)}</td>
                  <td className="num">{money(q.data.totals.closeDr)}</td>
                  <td className="num">{money(q.data.totals.closeCr)}</td>
                </tr>
              </tfoot>
            </table>
          </Card>
        )
      )}
      <PrintFooter />
    </div>
  );
}

export function GeneralLedger() {
  const { t } = useTranslation();
  const { fund } = useFund();
  const { name } = useFmt();
  return <GeneralLedgerView fundId={fund.id} title={name(fund)} crumb={<FundCrumb page={t('nav.generalLedger')} />} />;
}

export function TrialBalance() {
  const { t } = useTranslation();
  const { fund } = useFund();
  const { name } = useFmt();
  return <TrialBalanceView fundId={fund.id} title={name(fund)} crumb={<FundCrumb page={t('nav.trialBalance')} />} />;
}

/** Tabs across the all-funds (consolidated) reports. */
export function ConsolidatedTabs() {
  const { t } = useTranslation();
  const tabs = [
    ['/consolidated', 'cashBook'],
    ['/consolidated/general-ledger', 'generalLedger'],
    ['/consolidated/trial-balance', 'trialBalance'],
  ] as const;
  return (
    <nav className="no-print -mx-1 mb-4 flex gap-1 overflow-x-auto border-b border-border pb-px">
      {tabs.map(([to, key]) => (
        <NavLink
          key={key}
          to={to}
          end
          className={({ isActive }) => cx('whitespace-nowrap rounded-t-md border-b-2 px-3 py-2 text-sm font-medium', isActive ? 'border-primary text-primary' : 'border-transparent text-subtle hover:text-fg')}
        >
          {t(`nav.${key}`)}
        </NavLink>
      ))}
    </nav>
  );
}

export function ConsolidatedGeneralLedger() {
  const { t } = useTranslation();
  return (
    <>
      <ConsolidatedTabs />
      <GeneralLedgerView title={t('nav.consolidated')} crumb={<Breadcrumb items={[{ label: t('nav.consolidated'), to: '/consolidated' }, { label: t('nav.generalLedger') }]} />} />
    </>
  );
}

export function ConsolidatedTrialBalance() {
  const { t } = useTranslation();
  return (
    <>
      <ConsolidatedTabs />
      <TrialBalanceView title={t('nav.consolidated')} crumb={<Breadcrumb items={[{ label: t('nav.consolidated'), to: '/consolidated' }, { label: t('nav.trialBalance') }]} />} />
    </>
  );
}
