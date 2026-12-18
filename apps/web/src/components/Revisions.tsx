import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Printer } from 'lucide-react';
import { useState } from 'react';
import { adToBs, todayAdNepal } from '@pa/core';
import { api, patch } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import { Button, Card, ErrorBox, Spinner } from './ui';

export interface Revision {
  id: string; fundId: string; voucherId: string; voucherNumber: number | null; revision: number; reason: string; editedBy: string; editedAt: string;
  changes: { field: string; before: string[]; after: string[] }[];
}

/** What was corrected, field by field: old value struck through, new value below it. */
function Revisions({ items, withVoucher }: { items: Revision[]; withVoucher?: boolean }) {
  const { t } = useTranslation();
  const { meta } = useSession();
  const { digits, name } = useFmt();
  const when = (iso: string) => `${adToBs(todayAdNepal(new Date(iso)))} ${new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  const show = (field: string, s: string) => (field === 'type' ? t(`vtype.${s}`) : digits(s));
  const fund = (id: string) => meta?.funds.find((f) => f.id === id);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-muted text-left text-subtle">
          <tr>
            <th className="px-3 py-2">{withVoucher ? t('voucher.number') : t('correct.revision')}</th>
            <th className="px-3 py-2">{t('correct.when')}</th>
            <th className="px-3 py-2">{t('correct.what')}</th>
            <th className="px-3 py-2">{t('correct.reason')}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((r) => {
            const f = fund(r.fundId);
            return (
              <tr key={r.id} className="border-t border-border align-top">
                <td className="px-3 py-2">
                  {withVoucher ? (
                    <>
                      {f ? (
                        <Link className="font-medium text-primary hover:underline" to={`/f/${f.source.toLowerCase()}/${f.nature.toLowerCase()}/vouchers/${r.voucherId}`}>
                          {digits(r.voucherNumber ?? '—')}
                        </Link>
                      ) : digits(r.voucherNumber ?? '—')}
                      <div className="text-xs text-subtle">{name(f)}</div>
                    </>
                  ) : digits(r.revision)}
                </td>
                <td className="whitespace-nowrap px-3 py-2">
                  {digits(when(r.editedAt))}
                  <div className="text-xs text-subtle">{r.editedBy}</div>
                </td>
                <td className="space-y-2 px-3 py-2">
                  {r.changes.map((c) => (
                    <div key={c.field}>
                      <div className="text-xs font-semibold text-subtle">{t(`correct.f_${c.field}`)}</div>
                      <div className="text-danger line-through decoration-danger/60">{c.before.length ? c.before.map((s, i) => <div key={i}>{show(c.field, s)}</div>) : '—'}</div>
                      <div className="font-medium text-success">{c.after.length ? c.after.map((s, i) => <div key={i}>{show(c.field, s)}</div>) : '—'}</div>
                    </div>
                  ))}
                </td>
                <td className="max-w-[260px] px-3 py-2">{digits(r.reason)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** History under a voucher; nothing is shown if it was never corrected. */
export function VoucherHistory({ id }: { id: string }) {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ['revisions', id], queryFn: () => api<Revision[]>(`/vouchers/${id}/revisions`) });
  if (!q.data?.length) return null;
  return (
    <Card className="no-print mx-auto mt-4 max-w-[1100px]">
      <div className="border-b border-border px-4 py-3 font-semibold">{t('correct.history')}</div>
      <Revisions items={q.data} />
    </Card>
  );
}

/** Every correction of the selected fiscal year, printable. */
export function ChangesReport() {
  const { t } = useTranslation();
  const { meta, fy } = useSession();
  const { digits, name } = useFmt();
  const q = useQuery({ queryKey: ['revisions', 'fy', fy?.id], queryFn: () => api<Revision[]>(`/voucher-revisions?fy=${fy!.id}`), enabled: !!fy });
  return (
    <Card className="print-sheet">
      <div className="print-only p-3 text-center font-bold">{name(meta?.org)}</div>
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="font-semibold">
          {t('correct.report')} — {t('common.fiscalYear')} {digits(fy?.code ?? '')}
        </div>
        {!!q.data?.length && (
          <Button size="sm" variant="secondary" className="no-print" onClick={() => window.print()}>
            <Printer className="h-4 w-4" /> {t('common.print')}
          </Button>
        )}
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Spinner /> : q.data.length ? <Revisions items={q.data} withVoucher /> : <p className="p-4 text-sm text-subtle">{t('correct.none')}</p>}
    </Card>
  );
}

/** Settings tab: the switch that allows correcting finalised vouchers, and the report of every correction. */
export function CorrectionSettings() {
  const { t } = useTranslation();
  const { meta } = useSession();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const on = !!meta?.org.editFinalised;
  const set = async (editFinalised: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      await patch('/organization', { editFinalised });
      await qc.invalidateQueries();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      <Card className="no-print space-y-3 p-4">
        <label className="flex cursor-pointer items-center gap-3 font-semibold">
          <input type="checkbox" className="h-5 w-5" checked={on} disabled={busy} onChange={(e) => set(e.target.checked)} />
          {t('correct.allow')}
        </label>
        <p className="text-sm text-subtle">{t('correct.allowHelp')}</p>
        <ErrorBox error={err} />
      </Card>
      <ChangesReport />
    </div>
  );
}
