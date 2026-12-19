import { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { formatNepali, parseAmount, toDevanagariDigits, todayBs } from '@pa/core';
import { useSession } from '../lib/session';
import type { Money } from '../lib/types';

export interface F203Line {
  side: 'DR' | 'CR';
  amount: Money;
  activityNo: string;
  componentNo: string;
  src1Agency: string;
  src1Method: string;
  src2Agency: string;
  src2Method: string;
  account: { code: string; nameNe: string; nameEn: string; folioNo: string; kind: string };
}
export interface F203Payee {
  sn: number;
  name: string;
  pan: string;
  bankName: string;
  accountNo: string;
  net: Money;
  tds?: Money;
  depositVoucherId?: string | null;
  billNo?: string;
  eftRef: string;
}
interface Signer {
  fullName?: string;
  post?: string;
  at?: string | null;
}
export interface F203Data {
  type: string;
  number: number | null;
  status?: string;
  dateBs: string;
  eftRef: string;
  projectName: string;
  budgetSubHead?: { code: string; nameNe: string; nameEn: string } | null;
  narration: string;
  mode?: string;
  /** पेस्की फर्छ्यौट: the advance being settled. */
  advance?: { number: number | null; dateBs: string; payees: { name: string; pan: string; bankName: string; accountNo: string }[] } | null;
  lines: F203Line[];
  payees: F203Payee[];
  totals: { debit: Money; credit: Money };
  wordsNe: string;
  wordsEn: string;
  signatures?: { prepared?: Signer | null; submitted?: Signer | null; approved?: Signer | null };
}


const MIN_LINE_ROWS = 5; // the paper form has 5 ruled rows
const MIN_PAYEE_ROWS = 2;
const N = toDevanagariDigits; // the form's own printed numbers are always Devanagari, like the paper

/** A blank of the paper form: the filled value on a dotted line, or just dots when empty. */
function Blank({ children, min = 'min-w-[6rem]' }: { children?: ReactNode; min?: string }) {
  const empty = children === undefined || children === null || children === '';
  return <span className={`inline-block border-b border-dotted border-fg/70 px-1 align-baseline ${min}`}>{empty ? ' ' : <b>{children}</b>}</span>;
}

/** One of the printed alternatives ("साधारण/समायोजन/फिर्ता समायोजन"); the one that applies is marked. */
const Opt = ({ on, children }: { on: boolean; children: ReactNode }) => (on ? <b className="underline decoration-2 underline-offset-2">{children}</b> : <span>{children}</span>);

/** म.ले.प. फाराम नं. २०३ गोश्वारा भौचर (विनियोजन) — a word-for-word copy of the printed government form. */
export function Form203({ v }: { v: F203Data }) {
  const { meta, can } = useSession();
  // Every number on the voucher is in Nepali digits (०-९), whatever the screen's 123/१२३ setting —
  // amounts, dates, codes, account nos. and also digits typed inside text (project name, narration).
  const digits = (s: string | number | null | undefined) => toDevanagariDigits(String(s ?? ''));
  const paisa = (p: bigint) => formatNepali(p, { devanagari: true });
  const money = (m: string | null | undefined) => (m == null || m === '' ? '' : paisa(parseAmount(m)));
  const org = meta?.org;
  const logoBox = 'grid h-24 w-24 place-items-center border border-dashed border-fg/50 text-xs text-subtle print:invisible';
  const sigDate = (s?: Signer | null) => (s?.at ? digits(todayBs(new Date(s.at))) : ''); // BS date, Nepal time
  const lineAmt = (l: F203Line, side: 'DR' | 'CR') => (l.side === side ? money(l.amount) : '');
  // An income voucher pays nobody: its payer and receipt no. go into the narration, the payee table stays blank.
  const receipt = v.mode === 'RECEIPT' ? v.payees[0] : undefined;
  // A settlement pays nobody for its bills (the advance did): only what is paid beyond the advance, to its holder.
  const holder = v.mode === 'SETTLEMENT' ? v.advance?.payees[0] : undefined;
  const extra = v.mode === 'SETTLEMENT' ? v.lines.find((l) => l.side === 'CR' && l.account.kind === 'BANK')?.amount : undefined;
  const payees: F203Payee[] = receipt ? [] : v.mode === 'SETTLEMENT' ? (holder && extra ? [{ ...holder, sn: 1, net: extra } as F203Payee] : []) : v.payees;
  const narration = digits(v.narration.trim().replace(/[।.]+$/, '') + (receipt ? ` — बुझाउने: ${receipt.name}${receipt.billNo ? `, रसिद नं. ${receipt.billNo}` : ''}` : holder ? ` — पेस्की: ${holder.name}, गो.भौ.नं. ${v.advance!.number ?? '-'}, मिति ${v.advance!.dateBs}` : ''));
  const payTotal = payees.reduce((s, p) => s + parseAmount(p.net), 0n);
  const blankLines = Math.max(0, MIN_LINE_ROWS - v.lines.length);
  const blankPayees = Math.max(0, MIN_PAYEE_ROWS - payees.length);

  return (
    <div lang="ne" className="print-sheet relative mx-auto max-w-[1100px] rounded-lg border border-border bg-surface p-6 text-[13px] leading-snug shadow-sm print:text-[10px]">
      {v.status === 'CANCELLED' && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <span className="rotate-[-20deg] rounded border-4 border-danger px-6 py-2 text-5xl font-bold text-danger opacity-60">रद्द</span>
        </div>
      )}

      {/* ── Header ─────────────────────────────────────────── */}
      <div className="grid grid-cols-[1fr_2fr_1fr] items-start gap-2">
        {/* Office logo (Settings → Organisation). Without one: an empty box on screen only, never printed. */}
        {org?.logo ? (
          <img src={org.logo} alt="लोगो" className="h-24 w-24 object-contain object-left-top print:h-20 print:w-20" />
        ) : can.admin && v.status ? ( // not in the preview of an unsaved voucher: leaving would lose it
          <Link to="/admin" state={{ tab: 'org' }} className={`${logoBox} hover:border-primary hover:text-primary`}>
            + लोगो
          </Link>
        ) : (
          <div className={logoBox}>लोगो</div>
        )}
        <div className="space-y-1 text-center">
          {/* The office's own names (Settings → Organisation) instead of the form's "संघ/प्रदेश/स्थानीय तह" choices. */}
          <div className="font-semibold">{org?.govLevelNe}</div>
          {org?.ministryNe && <div className="font-semibold">{org.ministryNe}</div>}
          <div className="text-base font-bold">{org?.nameNe}</div>
          <div>
            कार्यालय कोड :<Blank>{org?.officeCode ? digits(org.officeCode) : ''}</Blank>
          </div>
          <div className="pt-2 text-base font-bold">गोश्वारा भौचर (विनियोजन)</div>
        </div>
        <div className="text-right text-xs">म.ले.प.फाराम नं: २०३</div>
      </div>

      <div className="mt-3 flex flex-wrap items-end justify-between gap-x-8 gap-y-1">
        <div className="space-y-1">
          <div>
            भौचरको प्रकार : <Opt on={v.type === 'NORMAL'}>साधारण</Opt>/<Opt on={v.type === 'ADJUSTMENT'}>समायोजन</Opt>/<Opt on={v.type === 'REVERSAL'}>फिर्ता समायोजन</Opt>
          </div>
          <div>
            बजेट उपशीर्षक नम्बर: <Blank min="min-w-[10rem]">{v.budgetSubHead ? digits(`${v.budgetSubHead.code} ${v.budgetSubHead.nameNe}`) : ''}</Blank>
          </div>
          <div>
            आयोजना/कार्यक्रमको नाम: <Blank min="min-w-[14rem]">{digits(v.projectName)}</Blank>
          </div>
        </div>
        <div className="space-y-1">
          <div>
            मिति :<Blank>{digits(v.dateBs)}</Blank>
          </div>
          <div>
            गो.भौ.नं.:<Blank>{v.number != null ? digits(v.number) : v.status && v.status !== 'APPROVED' ? '(अन्तिम गरेपछि)' : ''}</Blank>
          </div>
          <div>
            विद्युतीय कारोबार संकेत नं :<Blank>{digits(v.eftRef)}</Blank>
          </div>
        </div>
      </div>

      {/* ── Main 12-column table ───────────────────────────── */}
      <div className="mt-3 overflow-x-auto">
        <table className="form-table min-w-[900px]">
          <thead>
            <tr>
              <th rowSpan={3}>डे./क्रे.</th>
              <th colSpan={2}>खर्च शीर्षक</th>
              <th colSpan={2}>अन्य संकेत</th>
              <th rowSpan={3}>खाता पाना नं</th>
              <th colSpan={4}>स्रोत विवरण</th>
              <th rowSpan={3}>डेबिट रु.</th>
              <th rowSpan={3}>क्रेडिट रु.</th>
            </tr>
            <tr>
              <th rowSpan={2}>नम्बर</th>
              <th rowSpan={2} className="min-w-[170px]">
                नाम
              </th>
              <th rowSpan={2}>क्रियाकलाप नं.</th>
              <th rowSpan={2}>कम्पोनेन्ट नं.</th>
              <th colSpan={2}>प्राथमिक तह</th>
              <th colSpan={2}>द्वितीय तह</th>
            </tr>
            <tr>
              <th>स्रोत व्यहोर्ने निकाय</th>
              <th>भुक्तानी विधि</th>
              <th>स्रोत व्यहोर्ने निकाय</th>
              <th>भुक्तानी विधि</th>
            </tr>
            <tr>
              {Array.from({ length: 12 }, (_, i) => (
                <th key={i} className="font-normal">
                  {N(String(i + 1))}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {v.lines.map((l, i) => (
              <tr key={i}>
                <td className="text-center">{l.side === 'DR' ? 'डे.' : 'क्रे.'}</td>
                <td className="text-center">{digits(l.account.code)}</td>
                <td>{digits(l.account.nameNe)}</td>
                <td className="text-center">{digits(l.activityNo)}</td>
                <td className="text-center">{digits(l.componentNo)}</td>
                <td className="text-center">{digits(l.account.folioNo)}</td>
                <td>{digits(l.src1Agency)}</td>
                <td>{digits(l.src1Method)}</td>
                <td>{digits(l.src2Agency)}</td>
                <td>{digits(l.src2Method)}</td>
                <td className="num">{lineAmt(l, 'DR')}</td>
                <td className="num">{lineAmt(l, 'CR')}</td>
              </tr>
            ))}
            {Array.from({ length: blankLines }, (_, i) => (
              <tr key={`b${i}`}>
                {Array.from({ length: 12 }, (_, k) => (
                  <td key={k}>&nbsp;</td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={10} className="text-center">
                जम्मा
              </td>
              <td className="num">{money(v.totals.debit)}</td>
              <td className="num">{money(v.totals.credit)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="mt-2">
        जम्मा रकम अक्षरमा<Blank min="min-w-[28rem]">{v.wordsNe}</Blank> ।
      </div>

      <div className="mt-2 font-semibold underline">कारोबारको संक्षिप्त ब्यहोरा</div>
      <div className="mt-1">
        ( <Blank min="min-w-[28rem]">{narration}</Blank> । )
      </div>

      {/* ── Payee table ────────────────────────────────────── */}
      <div className="mt-2 font-semibold">(भुक्तानी प्रयोजनका लागि)</div>
      <div className="overflow-x-auto">
        <table className="form-table min-w-[700px]">
          <thead>
            <tr>
              <th className="w-12">क्र.सं.</th>
              <th>भुक्तानी पाउनेको नाम</th>
              <th>स्थायी लेखा नं</th>
              <th>बैंकको नाम र शाखा</th>
              <th>बैंक खाता नं</th>
              <th>भुक्तानी रकम</th>
              <th>दस्तखत/विद्युतीय कारोबार नं.</th>
            </tr>
          </thead>
          <tbody>
            {payees.map((p) => (
              <tr key={p.sn}>
                <td className="text-center">{digits(p.sn)}</td>
                <td>{digits(p.name)}</td>
                <td className="text-center">{digits(p.pan)}</td>
                <td>{digits(p.bankName)}</td>
                <td>{digits(p.accountNo)}</td>
                <td className="num">{money(p.net)}</td>
                <td>{digits(p.eftRef)}</td>
              </tr>
            ))}
            {Array.from({ length: blankPayees }, (_, i) => (
              <tr key={`p${i}`}>
                {Array.from({ length: 7 }, (_, k) => (
                  <td key={k}>&nbsp;</td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={5} className="text-center">
                जम्मा
              </td>
              <td className="num">{payees.length ? paisa(payTotal) : ''}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      {/* ── Signatures ─────────────────────────────────────── */}
      {/* Two, as the office signs: who entered the voucher presents it (पेस गर्ने); no separate तयार गर्ने. */}
      <div className="mt-6 grid grid-cols-2 gap-6 print:mt-4">
        {([
          ['prepared', 'पेस गर्ने'],
          ['approved', 'स्वीकृत गर्ने'],
        ] as const).map(([k, label], i) => {
          const s = v.signatures?.[k];
          return (
            <div key={k} className={i === 1 ? 'justify-self-end' : ''}>
              <div className="space-y-1.5 print:space-y-1">
                <div>
                  {label} :<Blank min="min-w-[7rem]" />
                </div>
                <div>
                  नाम :<Blank min="min-w-[7rem]">{s?.fullName}</Blank>
                </div>
                <div>
                  पद :<Blank min="min-w-[7rem]">{s?.post}</Blank>
                </div>
                <div>
                  मिति :<Blank min="min-w-[7rem]">{sigDate(s)}</Blank>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
