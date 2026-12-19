import { HttpStatus, Injectable } from '@nestjs/common';
import { LedgerAccount, Prisma, VoucherLine, VoucherPayee } from '@prisma/client';
import { formatNepali } from '@pa/core';
import { PrismaService, Tx } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { assertPassword } from '../auth/auth.service';
import { AppError, Conflict, NotFound } from '../common/errors';
import type { Actor } from '../common/actor';
import { adDate, assertPeriodOpen, findFiscalYear } from '../master/fiscal';
import { accountBalance } from './ledger';
import { settledOf } from './advances';
import { VoucherInput, VouchersService } from './vouchers.service';

/** A tax-deposit voucher's money comes from its payments, so only these can be corrected on it directly. */
export interface DepositInput {
  mode: 'TAX_DEPOSIT';
  dateBs: string;
  eftRef?: string;
  narration: string;
}
export interface CorrectionOptions {
  reason: string;
  password: string;
  version?: number;
  /** The user has seen that the bank/cash balance goes below zero. */
  allowNegative?: boolean;
  /** The user has seen that the budget is exceeded: the reason for the correction then covers it. */
  allowOverBudget?: boolean;
}

const include = { lines: { orderBy: { lineNo: 'asc' } }, payees: { orderBy: { sn: 'asc' } } } satisfies Prisma.VoucherInclude;
type Full = Prisma.VoucherGetPayload<{ include: typeof include }>;
export interface FieldChange {
  field: string;
  before: string[];
  after: string[];
}

const lineKey = (ls: Pick<VoucherLine, 'side' | 'accountId' | 'amount'>[]) => ls.map((l) => `${l.side}${l.accountId}${l.amount}`).join();

/**
 * Correcting a finalised voucher (only while the office has switched it on, only the Super Admin, with password and
 * reason). The voucher keeps its number and place in the books; every change is kept as a revision and in the audit log.
 */
@Injectable()
export class CorrectionService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly vouchers: VouchersService) {}

  async correct(actor: Actor, id: string, input: VoucherInput | DepositInput, opts: CorrectionOptions) {
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: actor.orgId } });
    if (!org.editFinalised) throw new AppError('CORRECTION_OFF', {}, HttpStatus.FORBIDDEN);
    await assertPassword(this.prisma, actor.userId, opts.password);
    return this.prisma.$transaction(
      async (tx) => {
        // The lock finalising takes: balances, budgets and tax links must hold still.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'approve:' + actor.orgId}))`;
        const before = await tx.voucher.findFirst({ where: { id, orgId: actor.orgId }, include });
        if (!before) throw NotFound('VOUCHER_NOT_FOUND');
        if (opts.version !== undefined && opts.version !== before.version) throw Conflict('VOUCHER_STALE');
        if (before.status !== 'APPROVED') throw Conflict('CORRECTION_ONLY_FINAL');
        if ((before.mode === 'TAX_DEPOSIT') !== (input.mode === 'TAX_DEPOSIT')) throw Conflict('TAX_DEPOSIT_NOT_EDITABLE');
        const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: before.fiscalYearId } });
        await assertPeriodOpen(tx, fy, before.dateBs);

        const deposits = await tx.voucher.findMany({ where: { id: { in: before.payees.flatMap((p) => p.depositVoucherId ?? []) } }, include });
        const money = [...new Set([before, ...deposits].flatMap((v) => v.lines).filter((l) => l.accountKind === 'BANK' || l.accountKind === 'CASH').map((l) => l.accountId))];
        const held = new Map<string, bigint>();
        for (const acc of money) held.set(acc, await accountBalance(tx, fy.id, acc));

        if (input.mode === 'TAX_DEPOSIT') await this.applyDeposit(tx, actor, before, input);
        else await this.apply(tx, actor, before, deposits, input, opts);

        const after = await tx.voucher.findUniqueOrThrow({ where: { id }, include });
        for (const l of after.lines) if ((l.accountKind === 'BANK' || l.accountKind === 'CASH') && !held.has(l.accountId)) held.set(l.accountId, (await accountBalance(tx, fy.id, l.accountId)) + (l.side === 'CR' ? l.amount : -l.amount));
        if (!opts.allowNegative)
          for (const [acc, was] of held) {
            const now = await accountBalance(tx, fy.id, acc);
            if (now < 0n && now < was) throw new AppError('CORRECTION_NEGATIVE', { account: (await tx.ledgerAccount.findUniqueOrThrow({ where: { id: acc } })).nameNe, balance: formatNepali(now) });
          }

        if (!(await this.revise(tx, actor, before, after, opts.reason))) throw new AppError('CORRECTION_NOTHING');
        for (const d of deposits) {
          const now = await tx.voucher.findUniqueOrThrow({ where: { id: d.id }, include });
          await this.revise(tx, actor, d, now, `गो.भौ.नं. ${before.number} सच्याउँदा: ${opts.reason}`);
        }
        return { id, number: after.number };
      },
      { maxWait: 10000, timeout: 25000 },
    );
  }

  private async apply(tx: Tx, actor: Actor, before: Full, deposits: Full[], input: VoucherInput, opts: CorrectionOptions) {
    const c = await this.vouchers.compose(tx, actor.orgId, before.fundId, input, before.id);
    // Numbers belong to a year's books: a voucher cannot move to another year.
    if (c.fiscalYearId !== before.fiscalYearId) throw new AppError('CORRECTION_OTHER_YEAR');
    for (const d of deposits) if (d.dateAd < c.dateAd) throw new AppError('CORRECTION_AFTER_DEPOSIT', { date: d.dateBs, number: String(d.number ?? '-') });
    const lines = c.lines.map((l) => ({ ...l, amount: BigInt(l.amount) }));
    // A change of date or text alone needs no new budget check.
    const override =
      lineKey(before.lines) === lineKey(lines)
        ? before.budgetOverrideReason
        : await this.vouchers.assertBudget(tx, { id: before.id, fiscalYearId: before.fiscalYearId, fundId: before.fundId, lines }, actor, opts.allowOverBudget ? opts.reason : undefined);

    if (before.mode === 'ADVANCE') {
      const { amount, settlements } = (await settledOf(tx, [before.id])).get(before.id)!;
      if (amount > 0n && (input.mode !== 'ADVANCE' || c.total < amount || settlements[0].dateAd < c.dateAd)) throw new AppError('ADVANCE_HAS_SETTLEMENT', { amount: formatNepali(amount), number: String(settlements[0].number ?? '-'), date: settlements[0].dateBs });
    }

    const links = this.depositLinks(before.payees, c.payees);
    await tx.voucherLine.deleteMany({ where: { voucherId: before.id } });
    await tx.voucherPayee.deleteMany({ where: { voucherId: before.id } });
    await tx.voucher.update({
      where: { id: before.id },
      data: {
        type: input.type, mode: input.mode, dateBs: input.dateBs, dateAd: c.dateAd, budgetSubHeadId: input.budgetSubHeadId ?? null, projectName: input.projectName ?? '', eftRef: input.eftRef ?? '',
        narration: input.narration.trim(), totalAmount: c.total, contingencyBp: c.contingencyBp, ...c.advance, budgetOverrideReason: override, version: { increment: 1 },
        lines: { createMany: { data: c.lines } },
        payees: { createMany: { data: c.payees.map((p) => ({ ...p, depositVoucherId: links.get(p.sn) ?? null })) } },
      },
    });

    // The deposit always equals the tax of its payments, so it changes along with them.
    for (const d of deposits) {
      const sum = (await tx.voucherPayee.aggregate({ where: { depositVoucherId: d.id }, _sum: { tds: true } }))._sum.tds ?? 0n;
      if (sum === d.totalAmount) continue;
      if (sum <= 0n) throw new AppError('CORRECTION_TAX_DEPOSITED', { number: String(d.number ?? '-') });
      await assertPeriodOpen(tx, await tx.fiscalYear.findUniqueOrThrow({ where: { id: d.fiscalYearId } }), d.dateBs);
      await tx.voucherLine.updateMany({ where: { voucherId: d.id }, data: { amount: sum } });
      await tx.voucher.update({ where: { id: d.id }, data: { totalAmount: sum, version: { increment: 1 } } });
    }
  }

  /** Which tax deposit each new payee row (by its number) belongs to. */
  private depositLinks(old: Pick<VoucherPayee, 'sn' | 'tds' | 'depositVoucherId'>[], now: { sn: number; tds?: bigint | number }[]): Map<number, string | null> {
    const taxed = old.filter((p) => p.tds > 0n);
    const next = now.filter((p) => BigInt(p.tds ?? 0) > 0n);
    const ids = new Set(taxed.map((p) => p.depositVoucherId));
    if (taxed.every((p) => !p.depositVoucherId)) return new Map();
    if (taxed.length === next.length && taxed.every((p) => next.some((n) => n.sn === p.sn && BigInt(n.tds ?? 0) === p.tds))) return new Map(taxed.map((p) => [p.sn, p.depositVoucherId]));
    // Tax changed: clear only when one deposit covers the whole voucher.
    if (ids.size !== 1) throw new AppError('CORRECTION_TAX_SPLIT');
    const [only] = ids;
    return new Map(next.map((p) => [p.sn, only]));
  }

  private async applyDeposit(tx: Tx, actor: Actor, before: Full, input: DepositInput) {
    const fy = await findFiscalYear(tx, actor.orgId, input.dateBs);
    if (fy.id !== before.fiscalYearId) throw new AppError('CORRECTION_OTHER_YEAR');
    await assertPeriodOpen(tx, fy, input.dateBs);
    const dateAd = adDate(input.dateBs);
    const late = await tx.voucherPayee.findFirst({ where: { depositVoucherId: before.id, voucher: { dateAd: { gt: dateAd } } }, include: { voucher: { select: { dateBs: true } } } });
    if (late) throw new AppError('TAX_DEPOSIT_BEFORE_PAYMENT', { date: late.voucher.dateBs });
    await tx.voucher.update({ where: { id: before.id }, data: { dateBs: input.dateBs, dateAd, eftRef: input.eftRef ?? '', narration: input.narration.trim(), version: { increment: 1 } } });
  }

  /** Records what changed between two states of a voucher. Returns false (and records nothing) if nothing did. */
  private async revise(tx: Tx, actor: Actor, before: Full, after: Full, reason: string) {
    const ids = [...new Set([...before.lines, ...after.lines].map((l) => l.accountId))];
    const accounts = new Map((await tx.ledgerAccount.findMany({ where: { id: { in: ids } } })).map((a) => [a.id, a]));
    const subs = new Map((await tx.budgetSubHead.findMany({ where: { orgId: actor.orgId } })).map((s) => [s.id, `${s.code} ${s.nameNe}`]));
    const [a, b] = [describe(before, accounts, subs), describe(after, accounts, subs)];
    const changes: FieldChange[] = Object.keys(a).filter((k) => a[k].join('\n') !== b[k].join('\n')).map((k) => ({ field: k, before: a[k], after: b[k] }));
    if (!changes.length) return false;
    const user = await tx.user.findUniqueOrThrow({ where: { id: actor.userId }, select: { fullName: true } });
    const revision = (await tx.voucherRevision.count({ where: { voucherId: before.id } })) + 1;
    await tx.voucherRevision.create({
      data: {
        orgId: actor.orgId, fundId: before.fundId, fiscalYearId: before.fiscalYearId, voucherId: before.id, voucherNumber: before.number, revision, reason,
        editedById: actor.userId, editedBy: user.fullName, changes: changes as unknown as Prisma.InputJsonValue,
      },
    });
    await this.audit.record(tx, actor, 'CORRECT', 'Voucher', before.id, before, { ...after, reason, revision });
    return true;
  }

  /** The revisions of one voucher, or of a whole year, newest first. */
  async revisions(actor: Actor, where: { voucherId?: string; fiscalYearId?: string }) {
    return this.prisma.voucherRevision.findMany({ where: { orgId: actor.orgId, ...where }, orderBy: [{ editedAt: 'desc' }, { revision: 'desc' }], take: 1000 });
  }
}

/** A voucher as readable text, field by field: what the history shows and compares. */
function describe(v: Full, accounts: Map<string, LedgerAccount>, subs: Map<string, string>): Record<string, string[]> {
  const some = (s: string | null | undefined) => (s ? [s] : []);
  return {
    date: [v.dateBs],
    type: [v.type],
    amount: [formatNepali(v.totalAmount)],
    lines: v.lines.map((l) => {
      const a = accounts.get(l.accountId);
      const code = a && /^\d+$/.test(a.code) ? ` (${a.code}${a.activityNo ? `/${a.activityNo}` : ''})` : '';
      const extra = [l.activityNo !== (a?.activityNo ?? '') ? l.activityNo : '', l.componentNo, l.src1Agency, l.src1Method, l.src2Agency, l.src2Method].filter(Boolean).join(', ');
      return `${l.side === 'DR' ? 'डे.' : 'क्रे.'} ${a?.nameNe ?? ''}${code}: ${formatNepali(l.amount)}${extra ? ` [${extra}]` : ''}`;
    }),
    payees: v.payees.map((p) => [p.name, p.billNo && `बिल ${p.billNo}`, p.billDateBs, formatNepali(p.gross), p.vatIncluded && 'मू.अ.कर', p.contingency && 'कन्टिन्जेन्सी', p.tds > 0n && `कर ${formatNepali(p.tds)}`, p.tdsOverrideReason].filter(Boolean).join(' · ')),
    narration: [v.narration],
    due: some(v.dueBs),
    subHead: some(v.budgetSubHeadId && subs.get(v.budgetSubHeadId)),
    projectName: some(v.projectName),
    eftRef: some(v.eftRef),
  };
}
