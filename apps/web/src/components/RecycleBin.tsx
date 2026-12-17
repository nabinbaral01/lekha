import { FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, RotateCcw, Trash2 } from 'lucide-react';
import { adToBs, todayAdNepal } from '@pa/core';
import { api, post } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import { Badge, Button, Card, Confirm, ErrorBox, Field, Input, Modal, Spinner } from './ui';

interface Batch { id: string; removedBy: string; removedAt: string; voucherCount: number }
interface BinVoucher { id: string; fundId: string; number: number | null; dateBs: string; status: string; narration: string; totalAmount: string }

/** Settings → start afresh: moves every voucher to the recycle bin; budgets and settings stay. */
export function RecycleBin() {
  const { t } = useTranslation();
  const { meta } = useSession();
  const { digits, money, name } = useFmt();
  const qc = useQueryClient();
  const bin = useQuery({ queryKey: ['recycle-bin'], queryFn: () => api<{ current: number; batches: Batch[] }>('/recycle-bin') });
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const [viewing, setViewing] = useState<Batch | null>(null);
  const [restoring, setRestoring] = useState<Batch | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState('');
  const list = useQuery({ queryKey: ['recycle-bin', viewing?.id], queryFn: () => api<BinVoucher[]>(`/recycle-bin/${viewing!.id}`), enabled: !!viewing });

  const close = () => (setAsking(false), setRestoring(null), setPassword(''), setErr(null));
  const run = async (fn: () => Promise<{ count: number }>, msg: string) => {
    setBusy(true);
    setErr(null);
    setDone('');
    try {
      const { count } = await fn();
      await qc.invalidateQueries();
      close();
      setDone(t(msg, { n: digits(count) }));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const clear = (e: FormEvent) => {
    e.preventDefault();
    run(() => post('/recycle-bin', { password }), 'admin.resetDone');
  };
  const when = (iso: string) => `${adToBs(todayAdNepal(new Date(iso)))} ${new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;

  if (!bin.data) return bin.error ? <ErrorBox error={bin.error} /> : <Spinner />;
  const current = bin.data.current;
  const facts = (
    <ul className="list-disc space-y-1 pl-5 text-sm">
      <li>{t('admin.resetGoes', { n: digits(current) })}</li>
      <li className="font-medium">{t('admin.resetStays')}</li>
      <li>{t('admin.resetUndo')}</li>
    </ul>
  );
  return (
    <div className="space-y-4">
      {done && <Card className="border-success/40 bg-success-soft p-3 text-sm text-success">✓ {done}</Card>}
      <Card className="space-y-4 p-4">
        <div className="font-semibold">{t('admin.resetTitle')}</div>
        {current ? facts : <p className="text-sm text-subtle">{t('admin.resetEmpty')}</p>}
        <Button variant="danger" disabled={!current} onClick={() => setAsking(true)}>
          <Trash2 className="h-4 w-4" /> {t('admin.resetBtn')}
        </Button>
      </Card>

      <Card>
        <div className="border-b border-border px-4 py-3 font-semibold">{t('admin.bin')}</div>
        {!bin.data.batches.length && <p className="p-4 text-sm text-subtle">{t('admin.binEmpty')}</p>}
        {bin.data.batches.map((b) => (
          <div key={b.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 text-sm last:border-0">
            <div>
              <div className="font-medium">{t('admin.binCount', { n: digits(b.voucherCount) })}</div>
              <div className="text-subtle">
                {digits(when(b.removedAt))} · {t('admin.binBy')}: {b.removedBy}
              </div>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" onClick={() => setViewing(b)}>
                <Eye className="h-4 w-4" /> {t('common.view')}
              </Button>
              <Button size="sm" onClick={() => setRestoring(b)}>
                <RotateCcw className="h-4 w-4" /> {t('admin.binRestore')}
              </Button>
            </div>
          </div>
        ))}
      </Card>

      <Modal open={asking} onClose={close} title={t('admin.resetBtn')}>
        <form onSubmit={clear} className="space-y-4">
          {facts}
          <Field required label={t('admin.freshPassword')}>
            <Input autoFocus type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={close}>
              {t('common.close')}
            </Button>
            <Button variant="danger" busy={busy} disabled={!password}>
              {t('admin.resetConfirm')}
            </Button>
          </div>
        </form>
      </Modal>

      <Confirm open={!!restoring} title={t('admin.binRestore')} message={restoring && t('admin.binRestoreMsg', { n: digits(restoring.voucherCount) })} busy={busy} error={err} onCancel={close} onConfirm={() => run(() => post(`/recycle-bin/${restoring!.id}/restore`), 'admin.binRestored')} />

      <Modal open={!!viewing} onClose={() => setViewing(null)} title={t('admin.bin')} wide>
        {list.error ? <ErrorBox error={list.error} /> : !list.data ? <Spinner /> : (
          <div className="max-h-[65vh] overflow-auto">
            <table className="w-full text-sm">
              <tbody>
                {list.data.map((v) => (
                  <tr key={v.id} className="border-b border-border last:border-0">
                    <td className="px-3 py-2">{name(meta?.funds.find((f) => f.id === v.fundId))}</td>
                    <td className="px-3 py-2">{v.number === null ? '—' : digits(v.number)}</td>
                    <td className="whitespace-nowrap px-3 py-2">{digits(v.dateBs)}</td>
                    <td className="px-3 py-2">{v.narration}</td>
                    <td className="px-3 py-2"><Badge>{t(`status.${v.status}`)}</Badge></td>
                    <td className="px-3 py-2 text-right tabular-nums">{money(v.totalAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </div>
  );
}
