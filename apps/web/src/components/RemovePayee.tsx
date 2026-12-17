import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { del } from '../lib/api';
import type { Payee } from '../lib/types';
import { Confirm } from './ui';

/** Asks, then removes a payee: deleted if on no voucher, otherwise only hidden from the list (the server decides). */
export function RemovePayee({ payee, onClose, onRemoved }: { payee: Payee | null; onClose: () => void; onRemoved?: (id: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const close = () => (setErr(null), onClose());
  const remove = async () => {
    if (!payee) return;
    setBusy(true);
    setErr(null);
    try {
      await del(`/payees/${payee.id}`);
      onRemoved?.(payee.id);
      await qc.invalidateQueries({ queryKey: ['payees'] });
      qc.invalidateQueries({ queryKey: ['banks'] });
      close();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Confirm
      open={!!payee}
      title={t('common.remove')}
      message={payee && t('admin.removePayeeMsg', { name: payee.name })}
      busy={busy}
      error={err}
      tone="danger"
      onCancel={close}
      onConfirm={remove}
    />
  );
}
