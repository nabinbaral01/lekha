import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Save } from 'lucide-react';
import { toLatinDigits } from '@pa/core';
import { api, ApiError } from '../lib/api';
import { useSession } from '../lib/session';
import { useFmt } from '../lib/prefs';
import type { Account } from '../lib/types';
import { FundCrumb, useFund } from '../components/Layout';
import { BsDateInput } from '../components/BsDateInput';
import { CorrectDialog } from '../components/CorrectDialog';
import { Button, Card, Combobox, ErrorBox, Field, Input, PageTitle, Select, Spinner, Textarea } from '../components/ui';
import VoucherEntry from './VoucherEntry';

interface Line { accountKind: string; accountId: string; side: 'DR' | 'CR'; amount: string }
interface V {
  id: string; version: number; status: string; mode: string; type: string; number: number; dateBs: string; narration: string; eftRef: string; projectName: string; budgetSubHeadId: string | null;
  fiscalYear: { id: string }; totalAmount: string; lines: Line[]; payees: { name: string; billNo: string }[];
}

/** Correct a finalised voucher. Payments and debit/credit vouchers use the normal form; income and tax deposits this one. */
export default function CorrectVoucher() {
  const { id } = useParams();
  const { can, meta, fy } = useSession();
  const q = useQuery({ queryKey: ['voucher', id], queryFn: () => api<V>(`/vouchers/${id}`) });
  if (!meta || !fy || q.isLoading) return <Spinner />;
  if (q.error || !q.data) return <ErrorBox error={q.error} />;
  if (!can.admin || !meta.org.editFinalised) return <ErrorBox error={new ApiError(403, 'CORRECTION_OFF')} />;
  if (q.data.status !== 'APPROVED') return <ErrorBox error={new ApiError(409, 'CORRECTION_ONLY_FINAL')} />;
  return q.data.mode === 'RECEIPT' || q.data.mode === 'TAX_DEPOSIT' ? <Short v={q.data} /> : <VoucherEntry />;
}

function Short({ v }: { v: V }) {
  const { t } = useTranslation();
  const { fund, base } = useFund();
  const fy = useSession().meta?.fiscalYears.find((y) => y.id === v.fiscalYear.id);
  const { digits, name } = useFmt();
  const income = v.mode === 'RECEIPT';
  const into = v.lines.find((l) => l.side === 'DR');
  const [f, setF] = useState({
    dateBs: v.dateBs, narration: v.narration, eftRef: v.eftRef, head: v.lines.find((l) => l.accountKind === 'REVENUE')?.accountId ?? null,
    depositTo: into?.accountKind === 'CASH' ? 'CASH' : 'BANK', amount: v.totalAmount, receivedFrom: v.payees[0]?.name ?? '', receiptNo: v.payees[0]?.billNo ?? '',
  });
  const [asking, setAsking] = useState(false);
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => api<Account[]>('/accounts'), enabled: income });
  const heads = (accounts.data ?? []).filter((a) => a.kind === 'REVENUE' && a.source === fund.source && (a.active || a.id === f.head));
  const body = () =>
    income
      ? {
          mode: 'RECEIPT', type: v.type, dateBs: f.dateBs, narration: f.narration, eftRef: f.eftRef, projectName: v.projectName, budgetSubHeadId: v.budgetSubHeadId,
          receipt: {
            revenueAccountId: f.head, depositTo: f.depositTo, amount: toLatinDigits(f.amount), receivedFrom: f.receivedFrom, receiptNo: f.receiptNo,
            ...(f.depositTo === 'BANK' && into?.accountKind === 'BANK' ? { bankAccountId: into.accountId } : {}),
          },
        }
      : { mode: 'TAX_DEPOSIT', dateBs: f.dateBs, narration: f.narration, eftRef: f.eftRef };
  return (
    <div>
      <FundCrumb page={t('correct.title')} />
      <PageTitle>
        {t('correct.title')} — {t('voucher.number')} {digits(v.number)}
      </PageTitle>
      <form onSubmit={(e) => (e.preventDefault(), setAsking(true))}>
        <Card className="grid gap-4 p-4 sm:grid-cols-2">
          {!income && <p className="text-sm text-subtle sm:col-span-2">{t('correct.depositHelp')}</p>}
          <Field required label={t('common.date')}>
            <BsDateInput autoFocus value={f.dateBs} onChange={(dateBs) => setF({ ...f, dateBs })} min={fy?.startBs} max={fy?.endBs} />
          </Field>
          <Field label={t('voucher.eft')}>
            <Input value={f.eftRef} onChange={(e) => setF({ ...f, eftRef: e.target.value })} />
          </Field>
          {income && (
            <>
              <Field required label={t('income.head')}>
                <Combobox items={heads} value={f.head} onChange={(head) => setF({ ...f, head })} getKey={(a) => a.id} getLabel={(a) => `${a.code} · ${name(a)}`} />
              </Field>
              <Field required label={t('common.amount')}>
                <Input inputMode="decimal" className="text-right" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
              </Field>
              <Field required label={t('income.receivedFrom')}>
                <Input value={f.receivedFrom} onChange={(e) => setF({ ...f, receivedFrom: e.target.value })} />
              </Field>
              <Field label={t('income.receiptNo')}>
                <Input value={f.receiptNo} onChange={(e) => setF({ ...f, receiptNo: e.target.value })} />
              </Field>
              <Field label={t('income.depositTo')}>
                <Select value={f.depositTo} onChange={(e) => setF({ ...f, depositTo: e.target.value })}>
                  <option value="BANK">{t('cashBook.bank')}</option>
                  <option value="CASH">{t('cashBook.cash')}</option>
                </Select>
              </Field>
            </>
          )}
          <Field required label={t('voucher.narration')} className="sm:col-span-2">
            <Textarea value={f.narration} onChange={(e) => setF({ ...f, narration: e.target.value })} />
          </Field>
          <div className="flex justify-end sm:col-span-2">
            <Button disabled={!f.narration.trim() || !f.dateBs || (income && (!f.head || !f.amount || !f.receivedFrom.trim()))}>
              <Save className="h-4 w-4" /> {t('correct.save')}
            </Button>
          </div>
        </Card>
      </form>
      <CorrectDialog open={asking} onClose={() => setAsking(false)} id={v.id} version={v.version} body={body} back={`${base}/vouchers/${v.id}`} />
    </div>
  );
}
