import { FormEvent, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { Button, ErrorBox, Field, Input, Modal, Textarea } from './ui';

/** What the user may push through after reading the warning. */
const FORCE: Record<string, object> = {
  VOUCHER_WARNINGS: { confirmDuplicate: true },
  BUDGET_EXCEEDED: { allowOverBudget: true },
  CORRECTION_NEGATIVE: { allowNegative: true },
};

/** Last step of correcting a finalised voucher: reason and password. `body` is the corrected voucher. */
export function CorrectDialog({ open, onClose, id, version, body, back }: { open: boolean; onClose: () => void; id: string; version?: number; body: () => object; back: string }) {
  const { t } = useTranslation();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [force, setForce] = useState<object>({});
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) (setPassword(''), setForce({}), setErr(null));
  }, [open]);
  const anyway = err instanceof ApiError && !!FORCE[err.code];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const extra = { ...force, ...(anyway ? FORCE[(err as ApiError).code] : {}) };
    setForce(extra);
    setBusy(true);
    setErr(null);
    try {
      await api(`/vouchers/${id}/correct`, { method: 'PUT', body: { ...body(), version, ...extra, reason, password } });
      await qc.invalidateQueries();
      nav(back);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={t('correct.title')}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm">{t('correct.confirm')}</p>
        <Field required label={t('correct.reason')} hint={t('correct.reasonHint')}>
          <Textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <Field required label={t('admin.freshPassword')}>
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        {!!err && <ErrorBox error={err} tone={anyway ? 'warn' : undefined} />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button busy={busy} disabled={reason.trim().length < 5 || !password}>
            {t(anyway ? 'correct.saveAnyway' : 'correct.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
