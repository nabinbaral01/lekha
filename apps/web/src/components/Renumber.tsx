import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown01 } from 'lucide-react';
import { api, post } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import { Button, Card, Confirm, cx, ErrorBox, Field, Select, Spinner } from './ui';

interface Row { id: string; dateBs: string; narration: string; totalAmount: string; from: number; to: number }

/** Settings → voucher numbers: shows every voucher's present and new number, then puts the series in date order. */
export function Renumber() {
  const { t } = useTranslation();
  const { meta, fy } = useSession();
  const { digits, money, name } = useFmt();
  const qc = useQueryClient();
  const [fundId, setFundId] = useState(meta?.funds[0]?.id ?? '');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState(0);
  const q = useQuery({ queryKey: ['renumber', fundId, fy?.id], queryFn: () => api<Row[]>(`/funds/${fundId}/renumber?fy=${fy!.id}`), enabled: !!fy && !!fundId });
  const changes = (q.data ?? []).filter((r) => r.from !== r.to);
  const apply = async () => {
    setBusy(true);
    setErr(null);
    try {
      const { count } = await post<{ count: number }>(`/funds/${fundId}/renumber`, { fiscalYearId: fy!.id, changes: changes.map((r) => ({ id: r.id, to: r.to })) });
      setAsking(false);
      setDone(count);
      await qc.invalidateQueries();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="space-y-4 p-4">
      <div className="font-semibold">{t('admin.renumber')}</div>
      <p className="text-sm text-subtle">{t('admin.renumberHelp')}</p>
      <div className="max-w-xl">
        <Field label={t('admin.fund')}>
          <Select value={fundId} onChange={(e) => (setFundId(e.target.value), setDone(0))}>
            {meta?.funds.map((f) => (
              <option key={f.id} value={f.id}>
                {name(f)}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {!!done && <p className="text-sm text-success">✓ {t('admin.renumberDone', { n: digits(done) })}</p>}
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Spinner /> : !changes.length ? (
        <p className="text-sm text-subtle">{t('admin.renumberOk')}</p>
      ) : (
        <>
          <div className="max-h-[55vh] overflow-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted text-left text-subtle">
                <tr>
                  <th className="px-3 py-2">{t('common.date')}</th>
                  <th className="whitespace-nowrap px-3 py-2">{t('admin.renumberFrom')}</th>
                  <th className="whitespace-nowrap px-3 py-2">{t('admin.renumberTo')}</th>
                  <th className="px-3 py-2">{t('voucher.narration')}</th>
                  <th className="px-3 py-2 text-right">{t('common.amount')}</th>
                </tr>
              </thead>
              <tbody>
                {q.data.map((r) => (
                  <tr key={r.id} className="border-t border-border">
                    <td className="whitespace-nowrap px-3 py-2">{digits(r.dateBs)}</td>
                    <td className="px-3 py-2">{digits(r.from)}</td>
                    <td className={cx('px-3 py-2', r.from !== r.to && 'font-semibold text-primary')}>{digits(r.to)}</td>
                    <td className="px-3 py-2">{r.narration}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{money(r.totalAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Button onClick={() => setAsking(true)}>
            <ArrowDown01 className="h-4 w-4" /> {t('admin.renumberBtn')}
          </Button>
        </>
      )}
      <Confirm open={asking} title={t('admin.renumber')} message={t('admin.renumberMsg', { n: digits(changes.length) })} busy={busy} error={err} onCancel={() => (setAsking(false), setErr(null))} onConfirm={apply} />
    </Card>
  );
}
