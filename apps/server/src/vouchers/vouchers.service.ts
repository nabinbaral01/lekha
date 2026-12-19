import { HttpStatus, Injectable } from '@nestjs/common';
import { AccountKind, LedgerAccount, Prisma, Side, VoucherType } from '@prisma/client';
import {
  amountInWords, buildPaymentLines, buildSettlementLines, buildTaxDepositLines, computeContingency, computeTds, formatNepali, isValidPan, LineLike, parseBs, settleAdvance, validateLines,
  ValidationIssue, voucherTotals,
} from '@pa/core';
import { PrismaService, Tx } from '../prisma.service';
import { depositNarration } from './numbering';
import { listAdvances, settledOf } from './advances';
import { AuditService } from '../audit/audit.service';
import { AppError, Conflict, Forbidden, NotFound } from '../common/errors';
import type { Actor } from '../common/actor';
import { accountBalance, allocations, expenseByStatus, netByAccount, openings, voucherHeads } from './ledger';
import { adDate, findFiscalYear, assertPeriodOpen } from '../master/fiscal';

export interface SourceCols {
  activityNo?: string;
  componentNo?: string;
  src1Agency?: string;
  src1Method?: string;
  src2Agency?: string;
  src2Method?: string;
}
export interface LineInput extends SourceCols {
  side: Side;
  accountId: string;
  amount: bigint;
}
export interface PaymentPayeeInput {
  payeeId: string;
  billNo?: string;
  billDateBs?: string;
  gross: bigint;
  vatIncluded: boolean;
  /** Contingency is kept back on this bill (at payment.contingencyBp). */
  contingency?: boolean;
  taxCode: string;
  tdsOverride?: bigint;
  tdsOverrideReason?: string;
}
export interface ManualPayeeInput {
  payeeId?: string;
  name: string;
  pan?: string;
  bankName?: string;
  accountNo?: string;
  amount: bigint;
  eftRef?: string;
}
export interface VoucherInput {
  type: VoucherType;
  dateBs: string;
  budgetSubHeadId?: string | null;
  projectName?: string;
  eftRef?: string;
  narration: string;
  mode: 'PAYMENT' | 'MANUAL' | 'RECEIPT' | 'ADVANCE' | 'SETTLEMENT';
  /** पेस्की given to one person. */
  advance?: { payeeId: string; amount: bigint; dueBs?: string; expenseAccountId?: string; bankAccountId?: string; paymentMethod: 'EFT' | 'CHEQUE' };
  /** पेस्की फर्छ्यौट: bills (all on one head) and/or money returned to the bank. */
  settlement?: SourceCols & { advanceId: string; expenseAccountId?: string; bankAccountId?: string; payees: PaymentPayeeInput[]; returned: bigint };
  /** आम्दानी: money received into the bank (or cash) against an income head of this fund's source. */
  receipt?: {
    revenueAccountId: string;
    depositTo: 'BANK' | 'CASH';
    bankAccountId?: string;
    amount: bigint;
    receivedFrom: string;
    receiptNo?: string;
  };
  payment?: SourceCols & {
    expenseAccountId: string;
    bankAccountId?: string;
    paymentMethod: 'EFT' | 'CHEQUE';
    /** Contingency rate in basis points; absent or 0 = none. */
    contingencyBp?: number;
    payees: PaymentPayeeInput[];
  };
  lines?: LineInput[];
  payees?: ManualPayeeInput[];
  /** User has seen the duplicate-bill warning and confirms. */
  confirmDuplicate?: boolean;
}

type LineData = Omit<Prisma.VoucherLineCreateManyInput, 'voucherId'>;
type PayeeData = Omit<Prisma.VoucherPayeeCreateManyInput, 'voucherId'>;

interface Composed {
  fiscalYearId: string;
  dateAd: Date;
  lines: LineData[];
  payees: PayeeData[];
  total: bigint;
  contingencyBp: number;
  advance: { advanceId: string | null; dueBs: string; advanceHeadId: string | null };
  warnings: ValidationIssue[];
}

const fail = (code: string, params: Record<string, string> = {}) => new AppError(code, params);
const invalid = (issues: ValidationIssue[]) => new AppError('VOUCHER_INVALID', {}, HttpStatus.BAD_REQUEST, issues);

const voucherInclude = {
  lines: { orderBy: { lineNo: 'asc' } },
  payees: { orderBy: { sn: 'asc' } },
  fund: true,
  attachments: { select: { id: true, kind: true, fileName: true, mime: true, size: true, uploadedAt: true } },
} satisfies Prisma.VoucherInclude;

export interface FinaliseOptions {
  version?: number;
  budgetOverrideReason?: string;
  /** The user has confirmed that the bank/cash balance may go below zero. */
  allowNegative?: boolean;
  /** कर जम्मा together with the payment: also post a tax-deposit voucher for the TDS this voucher withholds. */
  taxDeposit?: { dateBs: string; eftRef?: string };
}

@Injectable()
export class VouchersService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  // ───────────────────────────── composition & validation ─────────────────────────────

  private async fundOf(tx: Tx, orgId: string, fundId: string) {
    const fund = await tx.fund.findFirst({ where: { id: fundId, orgId } });
    if (!fund) throw NotFound('FUND_NOT_FOUND');
    return fund;
  }

  private async accountsById(tx: Tx, orgId: string, ids: string[]) {
    const list = await tx.ledgerAccount.findMany({ where: { orgId, id: { in: [...new Set(ids)] } } });
    return new Map(list.map((a) => [a.id, a]));
  }

  private async defaultAccount(tx: Tx, orgId: string, kind: AccountKind, code: string) {
    const list = await tx.ledgerAccount.findMany({ where: { orgId, kind, active: true }, orderBy: { sortOrder: 'asc' } });
    if (list.length !== 1) throw fail(code);
    return list[0];
  }

  /** कन्टिन्जेन्सी: the liability that holds what was kept back. Made when first needed. */
  private async contingencyAccount(tx: Tx, orgId: string) {
    const key = { orgId, kind: 'DEPOSIT' as const, code: 'CONTINGENCY', activityNo: '' };
    const found = await tx.ledgerAccount.findUnique({ where: { orgId_kind_code_activityNo: key } });
    if (found?.active) return found;
    return tx.ledgerAccount.upsert({ where: { orgId_kind_code_activityNo: key }, create: { ...key, nameNe: 'कन्टिन्जेन्सी', nameEn: 'Contingency', sortOrder: 5 }, update: { active: true } });
  }

  /** Tax rule in force for a code on a date (latest effectiveFrom <= date). */
  async taxRuleOn(tx: Tx, orgId: string, code: string, dateAd: Date) {
    const rule = await tx.taxRule.findFirst({ where: { orgId, code, effectiveFromAd: { lte: dateAd } }, orderBy: { effectiveFromAd: 'desc' } });
    if (!rule) throw fail('TAX_RULE_NOT_FOUND', { code });
    if (!rule.active) throw fail('TAX_RULE_INACTIVE', { code, name: rule.nameNe });
    return rule;
  }

  /**
   * Turns user input into exact voucher lines + payee rows, enforcing every structural rule.
   * The same function backs preview, create and update, so what the user previews is exactly what is saved.
   */
  async compose(tx: Tx, orgId: string, fundId: string, input: VoucherInput, voucherId?: string): Promise<Composed> {
    const org = await tx.organization.findUniqueOrThrow({ where: { id: orgId } });
    const fund = await this.fundOf(tx, orgId, fundId);
    parseBs(input.dateBs);
    const fy = await findFiscalYear(tx, orgId, input.dateBs);
    await assertPeriodOpen(tx, fy, input.dateBs);
    const dateAd = adDate(input.dateBs);
    if (!input.narration?.trim()) throw fail('NARRATION_REQUIRED');
    if (input.budgetSubHeadId && !(await tx.budgetSubHead.findFirst({ where: { id: input.budgetSubHeadId, orgId } }))) throw fail('SUBHEAD_NOT_FOUND');

    const issues: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    let lines: (LineLike & SourceCols)[] = [];
    let payees: PayeeData[] = [];
    let contingencyBp = 0;
    const advance: Composed['advance'] = { advanceId: null, dueBs: '', advanceHeadId: null };

    if (input.mode === 'PAYMENT' || input.mode === 'SETTLEMENT') {
      // The bills of a settlement follow the same rules as a payment's, but nobody is paid from the bank for them.
      const s = input.mode === 'SETTLEMENT' ? input.settlement : undefined;
      if (input.mode === 'SETTLEMENT' && !s) throw fail('ADVANCE_NOT_FOUND');
      const p = s ? { ...s, expenseAccountId: s.expenseAccountId ?? '', paymentMethod: 'CHEQUE' as const, contingencyBp: undefined } : input.payment;
      if (!p || (!s && !p.payees.length)) throw fail('PAYMENT_PAYEE_REQUIRED');
      const bank = p.bankAccountId
        ? (await this.accountsById(tx, orgId, [p.bankAccountId])).get(p.bankAccountId)
        : await this.defaultAccount(tx, orgId, 'BANK', 'BANK_ACCOUNT_REQUIRED');
      if (!bank || bank.kind !== 'BANK' || !bank.active) throw fail('BANK_ACCOUNT_REQUIRED');
      const tdsAcc = await this.defaultAccount(tx, orgId, 'TDS_PAYABLE', 'TDS_ACCOUNT_MISSING');

      let gross = 0n;
      let tds = 0n;
      for (const [i, pi] of p.payees.entries()) {
        const row = i + 1;
        const payee = await tx.payee.findFirst({ where: { id: pi.payeeId, orgId } });
        if (!payee) throw fail('PAYEE_NOT_FOUND');
        if (payee.pan && !isValidPan(payee.pan)) issues.push({ code: 'PAN_INVALID', line: row, params: { name: payee.name } });
        if (p.paymentMethod === 'EFT' && !payee.accountNo) issues.push({ code: 'PAYEE_BANK_REQUIRED', line: row, params: { name: payee.name } });
        if (pi.gross <= 0n) issues.push({ code: 'LINE_AMOUNT_POSITIVE', line: row });
        if (pi.billDateBs) parseBs(pi.billDateBs);
        const rule = await this.taxRuleOn(tx, orgId, pi.taxCode, dateAd);
        const calc = computeTds({ bill: pi.gross > 0n ? pi.gross : 0n, vatIncluded: pi.vatIncluded, rateBp: rule.rateBp, vatRateBp: org.vatRateBp, rounding: org.tdsRounding });
        let rowTds = calc.tds;
        let reason: string | null = null;
        if (pi.tdsOverride !== undefined && pi.tdsOverride !== calc.tds) {
          if (!pi.tdsOverrideReason || pi.tdsOverrideReason.trim().length < 5) issues.push({ code: 'TDS_OVERRIDE_REASON', line: row });
          if (pi.tdsOverride < 0n || pi.tdsOverride > pi.gross) issues.push({ code: 'TDS_OVERRIDE_RANGE', line: row });
          rowTds = pi.tdsOverride;
          reason = pi.tdsOverrideReason?.trim() ?? null;
        }
        if (rule.rateBp === 0 && !(pi.tdsOverrideReason?.trim())) issues.push({ code: 'TDS_EXEMPT_REASON', line: row });
        if (rule.rateBp === 0) reason = pi.tdsOverrideReason?.trim() ?? null;

        if (pi.billNo?.trim() && !input.confirmDuplicate) {
          const dup = await tx.voucherPayee.findFirst({
            where: { payeeId: payee.id, billNo: pi.billNo.trim(), voucher: { orgId, status: { not: 'CANCELLED' }, ...(voucherId ? { id: { not: voucherId } } : {}) } },
            include: { voucher: { select: { number: true, dateBs: true, status: true } } },
          });
          if (dup) warnings.push({ code: 'DUPLICATE_BILL', line: row, params: { name: payee.name, billNo: pi.billNo, voucher: String(dup.voucher.number ?? '-'), date: dup.voucher.dateBs } });
        }
        if (!input.confirmDuplicate && pi.gross > 0n) {
          const same = await tx.voucherPayee.findFirst({
            where: { payeeId: payee.id, gross: pi.gross, voucher: { orgId, dateBs: input.dateBs, status: { not: 'CANCELLED' }, ...(voucherId ? { id: { not: voucherId } } : {}) } },
          });
          if (same) warnings.push({ code: 'DUPLICATE_AMOUNT', line: row, params: { name: payee.name, amount: formatNepali(pi.gross) } });
        }
        gross += pi.gross;
        tds += rowTds;
        payees.push({
          sn: row,
          payeeId: payee.id,
          name: payee.name,
          pan: payee.pan,
          bankName: [payee.bankName, payee.bankBranch].filter(Boolean).join(', '),
          accountNo: payee.accountNo,
          billNo: pi.billNo?.trim() ?? '',
          billDateBs: pi.billDateBs ?? '',
          gross: pi.gross,
          vatIncluded: pi.vatIncluded,
          contingency: !!pi.contingency,
          taxCode: rule.code,
          taxRateBp: rule.rateBp,
          tds: rowTds,
          tdsOverrideReason: reason,
          net: pi.gross - rowTds,
          eftRef: '',
        });
      }
      const head = (await this.accountsById(tx, orgId, [p.expenseAccountId])).get(p.expenseAccountId);
      let contingency: { accountId: string; amount: bigint } | undefined;
      const counted = p.payees.filter((x) => x.contingency);
      if (counted.length && !p.contingencyBp) throw fail('CONTINGENCY_RATE_REQUIRED');
      if (p.contingencyBp && counted.length) {
        if (fund.source !== 'INTERNAL' || fund.nature !== 'CAPITAL' || !head?.contingencyBp) throw fail('CONTINGENCY_NOT_ALLOWED', { account: head ? `${head.code} ${head.nameNe}` : '' });
        contingencyBp = p.contingencyBp;
        const { contingency: amount } = computeContingency({ bills: counted.map((x) => ({ bill: x.gross, vatIncluded: x.vatIncluded })), rateBp: contingencyBp, vatRateBp: org.vatRateBp, rounding: org.tdsRounding });
        contingency = { accountId: (await this.contingencyAccount(tx, orgId)).id, amount };
      }
      const src: SourceCols = { activityNo: p.activityNo || head?.activityNo, componentNo: p.componentNo, src1Agency: p.src1Agency, src1Method: p.src1Method, src2Agency: p.src2Agency, src2Method: p.src2Method };
      let built: LineLike[];
      if (s) {
        const adv = await tx.voucher.findFirst({ where: { id: s.advanceId, orgId, fundId, mode: 'ADVANCE', status: 'APPROVED' }, include: { lines: true } });
        if (!adv) throw fail('ADVANCE_NOT_FOUND');
        if (dateAd < adv.dateAd) throw fail('ADVANCE_SETTLED_BEFORE_GIVEN', { date: adv.dateBs });
        const outstanding = adv.totalAmount - (await settledOf(tx, [adv.id], voucherId)).get(adv.id)!.amount;
        let r: ReturnType<typeof settleAdvance>;
        try {
          r = settleAdvance({ gross, tds, returned: s.returned, outstanding });
        } catch (e) {
          throw fail((e as Error).message);
        }
        advance.advanceId = adv.id;
        built = buildSettlementLines({ expenseAccountId: p.expenseAccountId, bankAccountId: bank.id, tdsAccountId: tdsAcc.id, advanceAccountId: adv.lines.find((l) => l.accountKind === 'ADVANCE')!.accountId, gross, tds, returned: s.returned, ...r });
      } else built = buildPaymentLines({ expenseAccountId: p.expenseAccountId, bankAccountId: bank.id, tdsAccountId: tdsAcc.id, bill: gross, tds, contingency });
      // Activity/component belong to the expense head only; funding source applies to every line.
      lines = built.map((l) =>
        l.accountKind === 'EXPENSE' ? { ...l, ...src } : { ...l, src1Agency: src.src1Agency, src1Method: src.src1Method, src2Agency: src.src2Agency, src2Method: src.src2Method },
      );
    } else if (input.mode === 'ADVANCE') {
      const a = input.advance;
      const payee = a && (await tx.payee.findFirst({ where: { id: a.payeeId, orgId } }));
      if (!a || !payee) throw fail('PAYEE_NOT_FOUND');
      const bank = a.bankAccountId ? (await this.accountsById(tx, orgId, [a.bankAccountId])).get(a.bankAccountId) : await this.defaultAccount(tx, orgId, 'BANK', 'BANK_ACCOUNT_REQUIRED');
      if (!bank || bank.kind !== 'BANK' || !bank.active) throw fail('BANK_ACCOUNT_REQUIRED');
      const account = await this.defaultAccount(tx, orgId, 'ADVANCE', 'ADVANCE_ACCOUNT_MISSING');
      if (a.paymentMethod === 'EFT' && !payee.accountNo) issues.push({ code: 'PAYEE_BANK_REQUIRED', line: 1, params: { name: payee.name } });
      if (a.dueBs && adDate(a.dueBs) < dateAd) throw fail('ADVANCE_DUE_BEFORE');
      if (a.expenseAccountId) {
        const head = (await this.accountsById(tx, orgId, [a.expenseAccountId])).get(a.expenseAccountId);
        if (!head || head.kind !== 'EXPENSE' || head.nature !== fund.nature || (head.source && head.source !== fund.source)) throw fail('PAYMENT_EXPENSE_HEAD_REQUIRED');
      }
      // Until the last advance is settled, another should not be given: warned about, then the user decides.
      if (!input.confirmDuplicate) {
        const others = await tx.voucher.findMany({ where: { orgId, mode: 'ADVANCE', status: 'APPROVED', payees: { some: { payeeId: payee.id } }, ...(voucherId ? { id: { not: voucherId } } : {}) }, select: { id: true, number: true, dateBs: true, totalAmount: true } });
        const settled = await settledOf(tx, others.map((o) => o.id));
        for (const o of others) {
          const left = o.totalAmount - settled.get(o.id)!.amount;
          if (left > 0n) warnings.push({ code: 'ADVANCE_UNSETTLED', params: { name: payee.name, amount: formatNepali(left), number: String(o.number ?? '-'), date: o.dateBs } });
        }
      }
      advance.dueBs = a.dueBs ?? '';
      advance.advanceHeadId = a.expenseAccountId ?? null;
      lines = [
        { side: 'DR', accountKind: 'ADVANCE', accountId: account.id, amount: a.amount },
        { side: 'CR', accountKind: 'BANK', accountId: bank.id, amount: a.amount },
      ];
      payees = [{ sn: 1, payeeId: payee.id, name: payee.name, pan: payee.pan, bankName: [payee.bankName, payee.bankBranch].filter(Boolean).join(', '), accountNo: payee.accountNo, billNo: '', gross: a.amount, tds: 0n, net: a.amount, eftRef: '' }];
    } else if (input.mode === 'RECEIPT') {
      const r = input.receipt;
      if (!r) throw fail('RECEIPT_REQUIRED');
      const head = (await this.accountsById(tx, orgId, [r.revenueAccountId])).get(r.revenueAccountId);
      if (!head || head.kind !== 'REVENUE') throw fail('INCOME_HEAD_REQUIRED');
      if (head.source !== fund.source) throw fail('INCOME_SOURCE_MISMATCH', { account: `${head.code} ${head.nameNe}` });
      const into =
        r.depositTo === 'CASH'
          ? await this.defaultAccount(tx, orgId, 'CASH', 'CASH_ACCOUNT_MISSING')
          : r.bankAccountId
            ? (await this.accountsById(tx, orgId, [r.bankAccountId])).get(r.bankAccountId)
            : await this.defaultAccount(tx, orgId, 'BANK', 'BANK_ACCOUNT_REQUIRED');
      if (!into || into.kind !== r.depositTo || !into.active) throw fail('BANK_ACCOUNT_REQUIRED');
      if (!r.receivedFrom.trim()) throw fail('RECEIVED_FROM_REQUIRED');
      lines = [
        { side: 'DR', accountKind: into.kind, accountId: into.id, amount: r.amount },
        { side: 'CR', accountKind: 'REVENUE', accountId: head.id, amount: r.amount },
      ];
      // The payer and receipt number are kept as the voucher's only party row (रसिद नं. in the bill-number column).
      payees = [{ sn: 1, payeeId: null, name: r.receivedFrom.trim(), pan: '', bankName: '', accountNo: '', billNo: r.receiptNo?.trim() ?? '', gross: r.amount, tds: 0n, net: r.amount, eftRef: '' }];
    } else {
      if (!input.lines?.length) throw fail('VOUCHER_MIN_LINES');
      lines = input.lines.map((l) => ({ ...l, accountKind: 'OTHER' as const }));
      payees = (input.payees ?? []).map((mp, i) => {
        if (mp.pan && !isValidPan(mp.pan)) issues.push({ code: 'PAN_INVALID', line: i + 1, params: { name: mp.name } });
        if (mp.amount <= 0n) issues.push({ code: 'LINE_AMOUNT_POSITIVE', line: i + 1 });
        return { sn: i + 1, payeeId: mp.payeeId ?? null, name: mp.name, pan: mp.pan ?? '', bankName: mp.bankName ?? '', accountNo: mp.accountNo ?? '', gross: mp.amount, tds: 0n, net: mp.amount, eftRef: mp.eftRef ?? '' };
      });
    }

    // Resolve accounts, set kinds, enforce capital/recurrent classification.
    const accounts = await this.accountsById(tx, orgId, lines.map((l) => l.accountId!).filter(Boolean));
    lines.forEach((l, i) => {
      const acc = l.accountId ? accounts.get(l.accountId) : undefined;
      if (!acc) {
        issues.push({ code: 'LINE_ACCOUNT_REQUIRED', line: i + 1 });
        return;
      }
      if (!acc.active) issues.push({ code: 'ACCOUNT_INACTIVE', line: i + 1, params: { account: acc.nameNe } });
      l.accountKind = acc.kind;
      if (acc.kind === 'EXPENSE' && acc.nature !== fund.nature) issues.push({ code: 'HEAD_NATURE_MISMATCH', line: i + 1, params: { account: `${acc.code} ${acc.nameNe}` } });
      if (acc.kind === 'EXPENSE' && acc.source && acc.source !== fund.source) issues.push({ code: 'HEAD_SOURCE_MISMATCH', line: i + 1, params: { account: `${acc.code} ${acc.nameNe}` } });
      if (acc.kind === 'REVENUE' && acc.source !== fund.source) issues.push({ code: 'INCOME_SOURCE_MISMATCH', line: i + 1, params: { account: `${acc.code} ${acc.nameNe}` } });
    });
    if ((input.mode === 'PAYMENT' || input.settlement?.payees.length) && lines[0]?.accountKind !== 'EXPENSE') issues.push({ code: 'PAYMENT_EXPENSE_HEAD_REQUIRED' });
    issues.push(...validateLines(lines).filter((i) => !(i.code === 'LINE_ACCOUNT_REQUIRED' && issues.some((x) => x.code === i.code && x.line === i.line))));
    if (issues.length) throw invalid(issues);
    if (warnings.length) throw new AppError('VOUCHER_WARNINGS', {}, HttpStatus.CONFLICT, warnings);

    return {
      fiscalYearId: fy.id,
      dateAd,
      total: voucherTotals(lines).debit,
      contingencyBp,
      advance,
      warnings,
      payees,
      lines: lines.map((l, i) => ({
        lineNo: i + 1,
        side: l.side,
        accountId: l.accountId!,
        accountKind: l.accountKind,
        amount: l.amount,
        activityNo: l.activityNo ?? '',
        componentNo: l.componentNo ?? '',
        src1Agency: l.src1Agency ?? '',
        src1Method: l.src1Method ?? '',
        src2Agency: l.src2Agency ?? '',
        src2Method: l.src2Method ?? '',
      })),
    };
  }

  // ───────────────────────────── budget & balance checks ─────────────────────────────

  /** Remaining budget per head after this voucher; returns the heads that would go negative. */
  private async budgetShortfalls(tx: Tx, v: { id: string; fiscalYearId: string; fundId: string; lines: { accountId: string; accountKind: AccountKind; side: Side; amount: bigint }[] }) {
    const thisNet = new Map<string, bigint>();
    for (const l of v.lines) if (l.accountKind === 'EXPENSE') thisNet.set(l.accountId, (thisNet.get(l.accountId) ?? 0n) + (l.side === 'DR' ? l.amount : -l.amount));
    const alloc = await allocations(tx, v.fiscalYearId, v.fundId);
    const spent = await expenseByStatus(tx, v.fiscalYearId, v.fundId, ['APPROVED'], v.id);
    const out: { accountId: string; available: bigint; needed: bigint }[] = [];
    for (const [acc, need] of thisNet) {
      if (need <= 0n) continue;
      const available = (alloc.get(acc) ?? 0n) - (spent.get(acc) ?? 0n);
      if (need > available) out.push({ accountId: acc, available, needed: need });
    }
    return out;
  }

  async assertBudget(tx: Tx, v: Parameters<VouchersService['budgetShortfalls']>[1], actor: Actor, overrideReason?: string | null) {
    const short = await this.budgetShortfalls(tx, v);
    if (!short.length) return null;
    if (actor.role === 'SUPER_ADMIN' && overrideReason && overrideReason.trim().length >= 5) return overrideReason.trim();
    const accs = await this.accountsById(tx, actor.orgId, short.map((s) => s.accountId));
    throw new AppError(
      'BUDGET_EXCEEDED',
      {},
      HttpStatus.BAD_REQUEST,
      short.map((s) => ({ code: 'BUDGET_EXCEEDED', params: { account: `${accs.get(s.accountId)?.code} ${accs.get(s.accountId)?.nameNe}`, available: formatNepali(s.available), needed: formatNepali(s.needed) } })),
    );
  }

  /** A bank/cash account going below zero is refused unless the user has confirmed it (allowNegative), e.g. when
   * the opening balance or income is not entered yet (balance is across all funds: the bank account is shared). */
  private async assertBalances(tx: Tx, v: { fiscalYearId: string; lines: { accountId: string; accountKind: AccountKind; side: Side; amount: bigint }[] }) {
    const net = new Map<string, bigint>();
    for (const l of v.lines) if (l.accountKind === 'BANK' || l.accountKind === 'CASH') net.set(l.accountId, (net.get(l.accountId) ?? 0n) + (l.side === 'DR' ? l.amount : -l.amount));
    for (const [acc, change] of net) {
      if (change >= 0n) continue;
      const bal = await accountBalance(tx, v.fiscalYearId, acc);
      if (bal + change < 0n) {
        const a = (await tx.ledgerAccount.findUniqueOrThrow({ where: { id: acc } })) as LedgerAccount;
        throw fail('INSUFFICIENT_BALANCE', { account: a.nameNe, balance: formatNepali(bal), needed: formatNepali(-change) });
      }
    }
  }

  // ───────────────────────────── commands ─────────────────────────────

  /** voucherId: the voucher being changed, so it is not compared with itself. */
  async preview(actor: Actor, fundId: string, input: VoucherInput, voucherId?: string) {
    const c = await this.compose(this.prisma, actor.orgId, fundId, input, voucherId);
    const accs = await this.accountsById(this.prisma, actor.orgId, c.lines.map((l) => l.accountId));
    return {
      total: c.total,
      ...this.words(c.total, input.mode === 'SETTLEMENT' ? [] : c.lines, input.type, c.contingencyBp > 0),
      lines: c.lines.map((l) => ({ ...l, account: this.accountView(accs.get(l.accountId)!) })),
      payees: c.payees,
    };
  }

  async create(actor: Actor, fundId: string, input: VoucherInput) {
    return this.prisma.$transaction(async (tx) => {
      const c = await this.compose(tx, actor.orgId, fundId, input);
      const v = await tx.voucher.create({
        data: {
          orgId: actor.orgId,
          fiscalYearId: c.fiscalYearId,
          fundId,
          type: input.type,
          mode: input.mode,
          dateBs: input.dateBs,
          dateAd: c.dateAd,
          budgetSubHeadId: input.budgetSubHeadId ?? null,
          projectName: input.projectName ?? '',
          eftRef: input.eftRef ?? '',
          narration: input.narration.trim(),
          totalAmount: c.total,
          contingencyBp: c.contingencyBp,
          ...c.advance,
          preparedById: actor.userId,
          lines: { createMany: { data: c.lines } },
          payees: { createMany: { data: c.payees } },
        },
        include: voucherInclude,
      });
      await this.audit.record(tx, actor, 'CREATE', 'Voucher', v.id, undefined, v);
      return v;
    });
  }

  private async loadForChange(tx: Tx, actor: Actor, id: string) {
    const v = await tx.voucher.findFirst({ where: { id, orgId: actor.orgId }, include: voucherInclude });
    if (!v) throw NotFound('VOUCHER_NOT_FOUND');
    return v;
  }

  private assertOwnerOrAdmin(actor: Actor, v: { preparedById: string }) {
    if (actor.role !== 'SUPER_ADMIN' && v.preparedById !== actor.userId) throw Forbidden('VOUCHER_NOT_OWNER');
  }

  /** Optimistic lock: refuses to act on a voucher someone else changed meanwhile. */
  private assertVersion(v: { version: number }, version?: number) {
    if (version !== undefined && version !== v.version) throw Conflict('VOUCHER_STALE');
  }

  async update(actor: Actor, id: string, input: VoucherInput, version?: number) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.loadForChange(tx, actor, id);
      this.assertVersion(before, version);
      if (before.status !== 'DRAFT') throw Conflict('VOUCHER_NOT_DRAFT');
      if (before.mode === 'TAX_DEPOSIT') throw Conflict('TAX_DEPOSIT_NOT_EDITABLE');
      this.assertOwnerOrAdmin(actor, before);
      const c = await this.compose(tx, actor.orgId, before.fundId, input, id);
      await tx.voucherLine.deleteMany({ where: { voucherId: id } });
      await tx.voucherPayee.deleteMany({ where: { voucherId: id } });
      const v = await tx.voucher.update({
        where: { id },
        data: {
          fiscalYearId: c.fiscalYearId,
          type: input.type,
          mode: input.mode,
          dateBs: input.dateBs,
          dateAd: c.dateAd,
          budgetSubHeadId: input.budgetSubHeadId ?? null,
          projectName: input.projectName ?? '',
          eftRef: input.eftRef ?? '',
          narration: input.narration.trim(),
          totalAmount: c.total,
          contingencyBp: c.contingencyBp,
          ...c.advance,
          version: { increment: 1 },
          lines: { createMany: { data: c.lines } },
          payees: { createMany: { data: c.payees } },
        },
        include: voucherInclude,
      });
      await this.audit.record(tx, actor, 'UPDATE', 'Voucher', id, before, v);
      return v;
    });
  }

  /** The approval step was removed: "submit" now finalises the voucher straight away (see approve). */
  async submit(actor: Actor, id: string, opts: FinaliseOptions) {
    return this.approve(actor, id, opts);
  }

  /**
   * Finalise (post) a voucher: DRAFT or SUBMITTED → APPROVED with the next गो.भौ.नं. There is no separate
   * approval step any more; whoever may write vouchers posts their own (the admin can post anyone's).
   * The date may be earlier than vouchers already posted: numbers follow posting order, books follow the date.
   * All checks still apply: open period, budget (only the admin may exceed it, with a reason),
   * bank/cash balance and tax-deposit totals.
   *
   * With opts.taxDeposit the TDS withheld by this voucher is deposited by a second voucher with the next number:
   *   payment  Dr expense (gross) / Cr bank (net) / Cr TDS payable (tax)
   *   deposit  Dr TDS payable (tax) / Cr bank (tax)
   * Both are posted in one transaction: if either is refused, neither is posted.
   */
  async approve(actor: Actor, id: string, opts: FinaliseOptions) {
    return this.prisma.$transaction(
      async (tx) => {
        // Serialise approvals per organisation: balance checks and numbering must see a stable ledger.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'approve:' + actor.orgId}))`;
        const posted = await this.post(tx, actor, id, opts);
        if (!opts.taxDeposit) return posted;

        const rowIds = posted.type === 'NORMAL' && posted.mode !== 'TAX_DEPOSIT' ? posted.payees.filter((p) => p.tds > 0n).map((p) => p.id) : [];
        const draft = await this.draftTaxDeposit(tx, actor, posted.fundId, {
          ...opts.taxDeposit,
          rowIds,
          fiscalYearId: posted.fiscalYearId,
          bankAccountId: posted.lines.find((l) => l.accountKind === 'BANK' && l.side === 'CR')?.accountId, // the account the payment left from
          narration: depositNarration(posted.number!),
        });
        const deposit = await this.post(tx, actor, draft.id, { allowNegative: opts.allowNegative });
        return { ...posted, taxDeposit: { id: deposit.id, number: deposit.number } };
      },
      { timeout: 20000 },
    );
  }

  /** Posts one voucher inside the caller's transaction, which must hold the approval lock (see approve). */
  private async post(tx: Tx, actor: Actor, id: string, opts: FinaliseOptions) {
    const v = await this.loadForChange(tx, actor, id);
    this.assertVersion(v, opts.version);
    if (v.status !== 'SUBMITTED' && v.status !== 'DRAFT') throw Conflict('VOUCHER_NOT_DRAFT');
    this.assertOwnerOrAdmin(actor, v);
    const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: v.fiscalYearId } });
    await assertPeriodOpen(tx, fy, v.dateBs);

    const override = await this.assertBudget(tx, v, actor, opts.budgetOverrideReason ?? v.budgetOverrideReason);
    if (!opts.allowNegative) await this.assertBalances(tx, v);
    if (v.mode === 'TAX_DEPOSIT') {
      const rows = await tx.voucherPayee.aggregate({ where: { depositVoucherId: v.id }, _sum: { tds: true } });
      if ((rows._sum.tds ?? 0n) !== v.totalAmount) throw fail('TAX_DEPOSIT_MISMATCH');
    }

    if (v.mode === 'SETTLEMENT') {
      // Another settlement may have been finalised since this one was written.
      const adv = await tx.voucher.findFirst({ where: { id: v.advanceId ?? '', mode: 'ADVANCE', status: 'APPROVED' }, select: { id: true, totalAmount: true } });
      if (!adv) throw fail('ADVANCE_NOT_FOUND');
      const left = adv.totalAmount - (await settledOf(tx, [adv.id])).get(adv.id)!.amount;
      const credit = (kind: AccountKind) => v.lines.reduce((s, l) => (l.side === 'CR' && l.accountKind === kind ? s + l.amount : s), 0n);
      if (credit('ADVANCE') > left || (credit('BANK') > 0n && credit('ADVANCE') !== left)) throw Conflict('ADVANCE_CHANGED', { left: formatNepali(left) });
    }

    await tx.voucherCounter.upsert({ where: { fundId_fiscalYearId: { fundId: v.fundId, fiscalYearId: v.fiscalYearId } }, create: { fundId: v.fundId, fiscalYearId: v.fiscalYearId }, update: {} });
    const [counter] = await tx.$queryRaw<{ nextNumber: number }[]>`
      SELECT "nextNumber" FROM "VoucherCounter" WHERE "fundId" = ${v.fundId} AND "fiscalYearId" = ${v.fiscalYearId} FOR UPDATE`;
    await tx.voucherCounter.update({ where: { fundId_fiscalYearId: { fundId: v.fundId, fiscalYearId: v.fiscalYearId } }, data: { nextNumber: counter.nextNumber + 1 } });

    const after = await tx.voucher.update({
      where: { id },
      data: {
        status: 'APPROVED', number: counter.nextNumber, approvedById: actor.userId, approvedAt: new Date(), budgetOverrideReason: override, rejectComment: null, version: { increment: 1 },
        ...(v.status === 'DRAFT' ? { submittedById: actor.userId, submittedAt: new Date() } : {}),
      },
      include: voucherInclude,
    });
    await this.audit.record(tx, actor, 'APPROVE', 'Voucher', id, { status: v.status }, { status: after.status, number: after.number, budgetOverrideReason: override, ...(opts.allowNegative ? { allowNegative: true } : {}) });
    return after;
  }

  async reject(actor: Actor, id: string, comment: string, version?: number) {
    if (!comment?.trim()) throw fail('REJECT_COMMENT_REQUIRED');
    return this.prisma.$transaction(async (tx) => {
      const v = await this.loadForChange(tx, actor, id);
      this.assertVersion(v, version);
      if (v.status !== 'SUBMITTED') throw Conflict('VOUCHER_NOT_SUBMITTED');
      const after = await tx.voucher.update({ where: { id }, data: { status: 'DRAFT', rejectComment: comment.trim(), submittedById: null, submittedAt: null, version: { increment: 1 } }, include: voucherInclude });
      await this.audit.record(tx, actor, 'REJECT', 'Voucher', id, { status: v.status }, { status: 'DRAFT', comment });
      return after;
    });
  }

  /** Only unapproved vouchers can be cancelled; approved ones are corrected with an adjustment/reversal voucher. */
  async cancel(actor: Actor, id: string, reason: string, version?: number) {
    if (!reason?.trim()) throw fail('CANCEL_REASON_REQUIRED');
    return this.prisma.$transaction(async (tx) => {
      const v = await this.loadForChange(tx, actor, id);
      this.assertVersion(v, version);
      if (v.status !== 'DRAFT' && v.status !== 'SUBMITTED') throw Conflict('VOUCHER_NOT_CANCELLABLE');
      this.assertOwnerOrAdmin(actor, v);
      await tx.voucherPayee.updateMany({ where: { depositVoucherId: id }, data: { depositVoucherId: null } });
      const after = await tx.voucher.update({ where: { id }, data: { status: 'CANCELLED', cancelledById: actor.userId, cancelledAt: new Date(), cancelReason: reason.trim(), version: { increment: 1 } }, include: voucherInclude });
      await this.audit.record(tx, actor, 'CANCEL', 'Voucher', id, { status: v.status }, { status: 'CANCELLED', reason });
      return after;
    });
  }

  /** भुक्तानी: record that the approved payment has actually been made (EFT/cheque reference). */
  async markPaid(actor: Actor, id: string, ref: string) {
    return this.prisma.$transaction(async (tx) => {
      const v = await this.loadForChange(tx, actor, id);
      if (v.status !== 'APPROVED') throw Conflict('VOUCHER_NOT_APPROVED');
      if (v.paidAt) throw Conflict('VOUCHER_ALREADY_PAID');
      const after = await tx.voucher.update({ where: { id }, data: { paidAt: new Date(), paidById: actor.userId, paidRef: ref.trim() }, include: voucherInclude });
      await this.audit.record(tx, actor, 'MARK_PAID', 'Voucher', id, undefined, { paidRef: ref });
      return after;
    });
  }

  /**
   * Migration from paper books mid-year: set the next गो.भौ.नं. once, before any voucher of the
   * fund/year has been approved. Afterwards numbering is strictly sequential and cannot be changed.
   */
  async setStartNumber(actor: Actor, fundId: string, fiscalYearId: string, nextNumber: number) {
    return this.prisma.$transaction(async (tx) => {
      await this.fundOf(tx, actor.orgId, fundId);
      if (!(await tx.fiscalYear.findFirst({ where: { id: fiscalYearId, orgId: actor.orgId } }))) throw NotFound('FISCAL_YEAR_NOT_FOUND');
      if (await tx.voucher.count({ where: { fundId, fiscalYearId, number: { not: null } } })) throw Conflict('VOUCHER_NUMBERING_STARTED');
      const key = { fundId_fiscalYearId: { fundId, fiscalYearId } };
      const before = await tx.voucherCounter.findUnique({ where: key });
      const after = await tx.voucherCounter.upsert({ where: key, create: { fundId, fiscalYearId, nextNumber }, update: { nextNumber } });
      await this.audit.record(tx, actor, 'SET_START_NUMBER', 'VoucherCounter', `${fundId}:${fiscalYearId}`, before, after);
      return after;
    });
  }

  // ───────────────────────────── TDS ─────────────────────────────

  /** TDS withheld on approved vouchers of a fund that has not yet been deposited. */
  async pendingTds(actor: Actor, fundId: string, fiscalYearId: string) {
    await this.fundOf(this.prisma, actor.orgId, fundId);
    const rows = await this.prisma.voucherPayee.findMany({
      where: {
        tds: { gt: 0 },
        voucher: { orgId: actor.orgId, fundId, fiscalYearId, status: 'APPROVED', mode: { not: 'TAX_DEPOSIT' } },
      },
      include: { voucher: { select: { id: true, number: true, dateBs: true, dateAd: true } } },
      orderBy: [{ voucher: { dateAd: 'asc' } }, { voucher: { number: 'asc' } }, { sn: 'asc' }],
    });
    const depIds = [...new Set(rows.map((r) => r.depositVoucherId).filter((x): x is string => !!x))];
    const deps = new Map((await this.prisma.voucher.findMany({ where: { id: { in: depIds } }, select: { id: true, status: true, number: true } })).map((d) => [d.id, d]));
    return rows
      .filter((r) => !r.depositVoucherId || deps.get(r.depositVoucherId)?.status !== 'APPROVED')
      .map((r) => ({
        id: r.id,
        voucherId: r.voucher.id,
        voucherNumber: r.voucher.number,
        dateBs: r.voucher.dateBs,
        name: r.name,
        pan: r.pan,
        gross: r.gross,
        taxCode: r.taxCode,
        tds: r.tds,
        depositVoucherId: r.depositVoucherId,
        depositStatus: r.depositVoucherId ? deps.get(r.depositVoucherId)?.status ?? null : null,
      }));
  }

  /** कर जम्मा: one click creates the deposit voucher (Dr TDS payable / Cr Bank) for the chosen TDS rows. */
  async createTaxDeposit(actor: Actor, fundId: string, input: { dateBs: string; rowIds: string[]; bankAccountId?: string; eftRef?: string; narration?: string }) {
    return this.prisma.$transaction((tx) => this.draftTaxDeposit(tx, actor, fundId, input));
  }

  private async draftTaxDeposit(tx: Tx, actor: Actor, fundId: string, input: { dateBs: string; rowIds: string[]; bankAccountId?: string; eftRef?: string; narration?: string; fiscalYearId?: string }) {
    await this.fundOf(tx, actor.orgId, fundId);
    const fy = await findFiscalYear(tx, actor.orgId, input.dateBs);
    // Deposited together with the payment: same year's books (a later year's deposit is made from the TDS page).
    if (input.fiscalYearId && fy.id !== input.fiscalYearId) throw fail('TAX_DEPOSIT_OTHER_YEAR');
    await assertPeriodOpen(tx, fy, input.dateBs);
    if (!input.rowIds.length) throw fail('TAX_DEPOSIT_EMPTY');
    const rows = await tx.voucherPayee.findMany({
      where: { id: { in: input.rowIds }, tds: { gt: 0 }, depositVoucherId: null, voucher: { orgId: actor.orgId, fundId, status: 'APPROVED' } },
      include: { voucher: { select: { dateAd: true, dateBs: true, number: true } } },
    });
    if (rows.length !== new Set(input.rowIds).size) throw Conflict('TAX_DEPOSIT_ROWS_UNAVAILABLE');
    // Tax cannot be handed over before it was withheld.
    const early = rows.find((r) => adDate(input.dateBs) < r.voucher.dateAd);
    if (early) throw fail('TAX_DEPOSIT_BEFORE_PAYMENT', { date: early.voucher.dateBs, number: String(early.voucher.number) });
    const amount = rows.reduce((s, r) => s + r.tds, 0n);
    const tdsAcc = await this.defaultAccount(tx, actor.orgId, 'TDS_PAYABLE', 'TDS_ACCOUNT_MISSING');
    const bank = input.bankAccountId
      ? await tx.ledgerAccount.findFirst({ where: { id: input.bankAccountId, orgId: actor.orgId, kind: 'BANK', active: true } })
      : await this.defaultAccount(tx, actor.orgId, 'BANK', 'BANK_ACCOUNT_REQUIRED');
    if (!bank) throw fail('BANK_ACCOUNT_REQUIRED');
    const lines = buildTaxDepositLines(tdsAcc.id, bank.id, amount);
    const v = await tx.voucher.create({
      data: {
        orgId: actor.orgId,
        fiscalYearId: fy.id,
        fundId,
        mode: 'TAX_DEPOSIT',
        dateBs: input.dateBs,
        dateAd: adDate(input.dateBs),
        eftRef: input.eftRef ?? '',
        narration: input.narration?.trim() || `कर कट्टी रकम राजस्व खातामा जम्मा (${rows.length})`,
        totalAmount: amount,
        preparedById: actor.userId,
        lines: { createMany: { data: lines.map((l, i) => ({ lineNo: i + 1, side: l.side, accountId: l.accountId!, accountKind: l.accountKind, amount: l.amount })) } },
      },
      include: voucherInclude,
    });
    await tx.voucherPayee.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { depositVoucherId: v.id } });
    await this.audit.record(tx, actor, 'CREATE', 'Voucher', v.id, undefined, { ...v, depositRows: rows.map((r) => r.id) });
    return v;
  }

  // ───────────────────────────── queries ─────────────────────────────

  /**
   * जम्मा रकम अक्षरमा: the office writes the money actually paid, i.e. the voucher total less the TDS withheld
   * (TDS credit; on a reversal the withheld TDS is the debit). A tax-deposit voucher withholds nothing itself,
   * so it keeps its full amount.
   */
  private words(total: bigint, lines: { side: string; accountKind?: string; amount: bigint | number }[], type?: string, contingency = false) {
    const side = type === 'REVERSAL' ? 'DR' : 'CR';
    // What the payee receives: neither the tax nor the contingency kept back.
    const tds = lines.reduce((s, l) => ((l.accountKind === 'TDS_PAYABLE' || (contingency && l.accountKind === 'DEPOSIT')) && l.side === side ? s + BigInt(l.amount) : s), 0n);
    const paid = total > tds ? total - tds : total;
    return { wordsNe: amountInWords(paid, 'ne'), wordsEn: amountInWords(paid, 'en') };
  }

  accountView(a: LedgerAccount) {
    return { id: a.id, kind: a.kind, code: a.code, activityNo: a.activityNo, nameNe: a.nameNe, nameEn: a.nameEn, folioNo: a.folioNo, source: a.source, contingencyBp: a.contingencyBp };
  }

  async get(actor: Actor, id: string) {
    const v = await this.prisma.voucher.findFirst({ where: { id, orgId: actor.orgId }, include: voucherInclude });
    if (!v) throw NotFound('VOUCHER_NOT_FOUND');
    const accs = await this.accountsById(this.prisma, actor.orgId, v.lines.map((l) => l.accountId));
    const userIds = [v.preparedById, v.submittedById, v.approvedById, v.cancelledById].filter((x): x is string => !!x);
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true, post: true } })).map((u) => [u.id, u]));
    const fy = await this.prisma.fiscalYear.findUniqueOrThrow({ where: { id: v.fiscalYearId } });
    const subHead = v.budgetSubHeadId ? await this.prisma.budgetSubHead.findUnique({ where: { id: v.budgetSubHeadId } }) : null;
    const { debit, credit } = voucherTotals(v.lines);
    return {
      ...v,
      fiscalYear: { id: fy.id, code: fy.code },
      budgetSubHead: subHead,
      totals: { debit, credit },
      ...this.words(v.totalAmount, v.mode === 'SETTLEMENT' ? [] : v.lines, v.type, v.contingencyBp > 0),
      advance: v.advanceId ? await this.prisma.voucher.findFirst({ where: { id: v.advanceId, orgId: actor.orgId }, select: { id: true, number: true, dateBs: true, totalAmount: true, payees: { select: { name: true, pan: true, bankName: true, accountNo: true }, take: 1 } } }) : null,
      lines: v.lines.map((l) => ({ ...l, account: this.accountView(accs.get(l.accountId)!) })),
      signatures: {
        prepared: { ...users.get(v.preparedById), at: v.preparedAt },
        submitted: v.submittedById ? { ...users.get(v.submittedById), at: v.submittedAt } : null,
        approved: v.approvedById ? { ...users.get(v.approvedById), at: v.approvedAt } : null,
      },
    };
  }

  async list(actor: Actor, fundId: string, q: { fiscalYearId: string; status?: string; search?: string; page: number; pageSize: number }) {
    await this.fundOf(this.prisma, actor.orgId, fundId);
    const where: Prisma.VoucherWhereInput = {
      orgId: actor.orgId,
      fundId,
      fiscalYearId: q.fiscalYearId,
      ...(q.status ? { status: q.status as never } : {}),
      ...(q.search
        ? {
            OR: [
              { narration: { contains: q.search, mode: 'insensitive' } },
              { payees: { some: { name: { contains: q.search, mode: 'insensitive' } } } },
              ...(/^\d+$/.test(q.search) ? [{ number: Number(q.search) }] : []),
            ],
          }
        : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.voucher.count({ where }),
      this.prisma.voucher.findMany({
        where,
        orderBy: [{ number: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: { id: true, number: true, dateBs: true, type: true, mode: true, status: true, narration: true, totalAmount: true, rejectComment: true, payees: { select: { name: true }, orderBy: { sn: 'asc' } }, lines: { select: { accountId: true, accountKind: true } } },
      }),
    ]);
    const heads = await voucherHeads(this.prisma, items);
    return { total, page: q.page, pageSize: q.pageSize, items: items.map(({ lines: _lines, ...v }) => ({ ...v, heads: heads.get(v.id) ?? [] })) };
  }

  /**
   * Balance (debit positive) of every account that is not an expense head, shown when choosing an account.
   * Bank and cash are shared, so theirs is across all funds; the others are this fund's own.
   */
  async accountBalances(actor: Actor, fundId: string, fiscalYearId: string) {
    await this.fundOf(this.prisma, actor.orgId, fundId);
    const accounts = await this.prisma.ledgerAccount.findMany({ where: { orgId: actor.orgId, kind: { not: 'EXPENSE' }, active: true }, select: { id: true, kind: true } });
    const [openAll, netAll, openFund, netFund] = await Promise.all([
      openings(this.prisma, fiscalYearId, null),
      netByAccount(this.prisma, fiscalYearId, null, { kinds: ['BANK', 'CASH'] }),
      openings(this.prisma, fiscalYearId, fundId),
      netByAccount(this.prisma, fiscalYearId, fundId),
    ]);
    return accounts.map((a) => {
      const shared = a.kind === 'BANK' || a.kind === 'CASH';
      return { id: a.id, balance: ((shared ? openAll : openFund).get(a.id) ?? 0n) + ((shared ? netAll : netFund).get(a.id) ?? 0n) };
    });
  }

  /** Per-head budget position for the entry screen (live remaining budget). */
  /** पेस्की of a fund: what was given, settled and is still out. */
  async advances(actor: Actor, fundId: string, fiscalYearId: string) {
    await this.fundOf(this.prisma, actor.orgId, fundId);
    return listAdvances(this.prisma, actor.orgId, fundId, fiscalYearId);
  }

  async budgetPosition(actor: Actor, fundId: string, fiscalYearId: string) {
    const fund = await this.fundOf(this.prisma, actor.orgId, fundId);
    const heads = await this.prisma.ledgerAccount.findMany({ where: { orgId: actor.orgId, kind: 'EXPENSE', nature: fund.nature, active: true, OR: [{ source: null }, { source: fund.source }] }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] });
    const alloc = await allocations(this.prisma, fiscalYearId, fundId);
    const spent = await netByAccount(this.prisma, fiscalYearId, fundId, { kinds: ['EXPENSE'] });
    const pending = await expenseByStatus(this.prisma, fiscalYearId, fundId, ['SUBMITTED', 'DRAFT']);
    return heads.map((h) => {
      const a = alloc.get(h.id) ?? 0n;
      const s = spent.get(h.id) ?? 0n;
      const p = pending.get(h.id) ?? 0n;
      return { ...this.accountView(h), allocated: a, spent: s, pending: p, remaining: a - s };
    });
  }
}
