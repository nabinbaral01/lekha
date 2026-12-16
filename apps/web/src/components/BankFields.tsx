import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Plus } from 'lucide-react';
import { api } from '../lib/api';
import { NEPAL_BANKS } from '../lib/banks';
import { cx, Field, Input } from './ui';

interface Option { value: string; search?: string }
const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** Text box with a list: pick an entry, or type a new one. onChange's second argument: chosen from the list. */
function SuggestInput({ value, onChange, options }: { value: string; onChange: (v: string, picked: boolean) => void; options: Option[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [typing, setTyping] = useState(false); // filter only once the user types; before that show the whole list
  const [hi, setHi] = useState(-1);
  const q = typing ? norm(value) : '';
  const list = options.filter((o) => norm(`${o.value} ${o.search ?? ''}`).includes(q));
  const isNew = typing && !!q && !options.some((o) => norm(o.value) === q);
  const show = () => (setOpen(true), setTyping(false), setHi(-1));
  const pick = (v: string) => (onChange(v, true), setOpen(false));
  return (
    <div className="relative">
      <Input
        className="pr-8"
        autoComplete="off"
        value={value}
        onFocus={show}
        onClick={() => !open && show()}
        onBlur={() => setOpen(false)}
        onChange={(e) => (onChange(e.target.value, false), setOpen(true), setTyping(true), setHi(-1))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') (e.preventDefault(), setOpen(true), setHi((h) => Math.min(h + 1, list.length - 1)));
          else if (e.key === 'ArrowUp') (e.preventDefault(), setHi((h) => Math.max(h - 1, -1)));
          else if (e.key === 'Enter' && open && (list[hi] || isNew)) (e.preventDefault(), list[hi] ? pick(list[hi].value) : setOpen(false));
          else if (e.key === 'Escape' && open) (e.stopPropagation(), setOpen(false));
        }}
      />
      <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle" />
      {open && (list.length > 0 || isNew) && (
        // Keep the focus in the box while the list is clicked or scrolled (losing it closes the list).
        <div className="absolute z-40 mt-1 max-h-56 w-full overflow-auto rounded-md border border-border bg-surface shadow-lg" onMouseDown={(e) => e.preventDefault()}>
          {list.map((o, k) => (
            <button
              type="button"
              tabIndex={-1}
              key={o.value}
              onClick={() => pick(o.value)}
              onMouseEnter={() => setHi(k)}
              className={cx('block w-full px-3 py-2 text-left text-sm', k === hi && 'bg-primary-soft', o.value === value && 'font-semibold')}
            >
              {o.value}
            </button>
          ))}
          {isNew && (
            <button type="button" tabIndex={-1} onClick={() => setOpen(false)} className="flex w-full items-center gap-2 border-t border-border px-3 py-2 text-left text-sm text-primary">
              <Plus className="h-4 w-4 shrink-0" /> {t('payeeForm.addNew', { name: value.trim() })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** First spelling wins; entries differing only in case or spacing are one. */
function unique(options: Option[]) {
  const seen = new Set<string>();
  return options.filter((o) => norm(o.value) && !seen.has(norm(o.value)) && seen.add(norm(o.value)));
}

/** Bank and branch: Nepal's banks plus every bank/branch saved before. A new one is offered from then on. */
export function BankFields({ bankName, bankBranch, onChange }: { bankName: string; bankBranch: string; onChange: (v: { bankName: string; bankBranch: string }) => void }) {
  const { t } = useTranslation();
  const saved = useQuery({ queryKey: ['banks'], queryFn: () => api<{ bankName: string; bankBranch: string }[]>('/banks') }).data ?? [];
  const banks = unique([...NEPAL_BANKS.map(([value, search]) => ({ value, search })), ...saved.map((s) => ({ value: s.bankName }))]);
  const branches = unique(saved.filter((s) => norm(s.bankName) === norm(bankName)).map((s) => ({ value: s.bankBranch })));
  return (
    <>
      <Field label={t('payeeForm.bankName')}>
        {/* A different bank chosen from the list: the old bank's branch no longer applies. */}
        <SuggestInput value={bankName} options={banks} onChange={(v, picked) => onChange({ bankName: v, bankBranch: picked && norm(v) !== norm(bankName) ? '' : bankBranch })} />
      </Field>
      <Field label={t('payeeForm.branch')}>
        <SuggestInput value={bankBranch} options={branches} onChange={(v) => onChange({ bankName, bankBranch: v })} />
      </Field>
    </>
  );
}
