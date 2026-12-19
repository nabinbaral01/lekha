import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CashBookColumns, cashBookColumns, parseBs } from '@pa/core';
import { PrismaService } from '../prisma.service';
import type { Actor } from '../common/actor';
import { NotFound } from '../common/errors';
import { adDate } from '../master/fiscal';
import { type FundScope, allocations, netByAccount, openings, voucherHeads } from '../vouchers/ledger';

type Cols = CashBookColumns;
const zero = (): Cols => ({ cashDr: 0n, cashCr: 0n, bankDr: 0n, bankCr: 0n, budgetExpense: 0n, advanceGiven: 0n, advanceSettled: 0n, miscDr: 0n, miscCr: 0n });
function add(a: Cols, b: Cols) {
  for (const k of Object.keys(a) as (keyof Cols)[]) a[k] += b[k];
}

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private async scope(actor: Actor, fundId: string | null, fiscalYearId: string) {
    const fy = await this.prisma.fiscalYear.findFirst({ where: { id: fiscalYearId, orgId: actor.orgId } });
    if (!fy) throw NotFound('FISCAL_YEAR_NOT_FOUND');
    const fund = fundId ? await this.prisma.fund.findFirst({ where: { id: fundId, orgId: actor.orgId } }) : null;
    if (fundId && !fund) throw NotFound('FUND_NOT_FOUND');
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: actor.orgId } });
    return { fy, fund, org };
  }

  /**
   * बैंक नगदी किताब. fundId null = consolidated across all funds (true balance of the shared bank account);
   * a source (आन्तरिक / अनुदान) = its capital and recurrent funds merged.
   * Opening row "मौज्दात जिम्मेवारी", then every approved voucher in date order with running cash and
   * bank balances to the paisa, monthly totals and carried-forward balances.
   */
  async cashBook(actor: Actor, of: string | null | { source: 'INTERNAL' | 'GRANT' }, fiscalYearId: string, fromBs?: string, toBs?: string) {
    const { fy, fund, org } = await this.scope(actor, typeof of === 'string' ? of : null, fiscalYearId);
    const fundId: FundScope = of && typeof of === 'object' ? (await this.prisma.fund.findMany({ where: { orgId: actor.orgId, source: of.source }, select: { id: true } })).map((f) => f.id) : of;
    const accounts = await this.prisma.ledgerAccount.findMany({ where: { orgId: actor.orgId, kind: { in: ['BANK', 'CASH'] } } });
    const bankIds = new Set(accounts.filter((a) => a.kind === 'BANK').map((a) => a.id));
    const cashIds = new Set(accounts.filter((a) => a.kind === 'CASH').map((a) => a.id));

    const open = await openings(this.prisma, fy.id, fundId);
    let bank = [...bankIds].reduce((s, id) => s + (open.get(id) ?? 0n), 0n);
    let cash = [...cashIds].reduce((s, id) => s + (open.get(id) ?? 0n), 0n);
    const fromAd = fromBs ? adDate(fromBs) : undefined;
    const toAd = toBs ? adDate(toBs) : undefined;
    if (fromAd) {
      const before = await netByAccount(this.prisma, fy.id, fundId, { kinds: ['BANK', 'CASH'], toAd: new Date(fromAd.getTime() - 86400000) });
      for (const [id, n] of before) bankIds.has(id) ? (bank += n) : cashIds.has(id) ? (cash += n) : 0;
    }
    const opening = { cash, bank, dateBs: fromBs ?? (await this.openingDate(fy.id, fundId)) ?? fy.startBs };

    const vouchers = await this.prisma.voucher.findMany({
      where: { orgId: actor.orgId, fiscalYearId: fy.id, status: 'APPROVED', ...(fundId ? { fundId: { in: [fundId].flat() } } : {}), dateAd: { ...(fromAd ? { gte: fromAd } : {}), ...(toAd ? { lte: toAd } : {}) } },
      include: { lines: true, fund: { select: { source: true, nature: true } } },
      orderBy: [{ dateAd: 'asc' }, { fundId: 'asc' }, { number: 'asc' }],
    });

    const heads = await voucherHeads(this.prisma, vouchers);
    const months: { y: number; m: number; rows: unknown[]; totals: Cols; closing: { cash: bigint; bank: bigint } }[] = [];
    const grand = zero();
    for (const v of vouchers) {
      const c = cashBookColumns(v.lines);
      cash += c.cashDr - c.cashCr;
      bank += c.bankDr - c.bankCr;
      const { y, m } = parseBs(v.dateBs);
      let month = months[months.length - 1];
      if (!month || month.y !== y || month.m !== m) months.push((month = { y, m, rows: [], totals: zero(), closing: { cash, bank } }));
      month.rows.push({ voucherId: v.id, number: v.number, dateBs: v.dateBs, heads: heads.get(v.id) ?? [], narration: v.narration, chequeNo: v.eftRef, fund: v.fund, ...c, cashBalance: cash, bankBalance: bank });
      add(month.totals, c);
      add(grand, c);
      month.closing = { cash, bank };
    }
    return {
      org: { nameNe: org.nameNe, nameEn: org.nameEn, districtNe: org.districtNe, districtEn: org.districtEn, accountsHeadName: org.accountsHeadName, accountsHeadPost: org.accountsHeadPost, officeHeadName: org.officeHeadName, officeHeadPost: org.officeHeadPost },
      fiscalYear: { id: fy.id, code: fy.code },
      fund,
      fromBs: fromBs ?? null,
      toBs: toBs ?? null,
      opening,
      months,
      totals: grand,
      closing: { cash, bank },
    };
  }

  private async openingDate(fiscalYearId: string, fundId: FundScope) {
    const o = await this.prisma.openingBalance.findFirst({ where: { fiscalYearId, ...(fundId ? { fundId: { in: [fundId].flat() } } : {}) }, orderBy: { dateBs: 'asc' } });
    return o?.dateBs;
  }

  /** हिसाब विवरण: विनियोजित / जम्मा खर्च / बचत per head. बचत is always computed, never typed. */
  async budgetStatement(actor: Actor, fundId: string, fiscalYearId: string, fromBs?: string, toBs?: string) {
    const { fy, fund, org } = await this.scope(actor, fundId, fiscalYearId);
    const alloc = await allocations(this.prisma, fy.id, fundId);
    const spent = await netByAccount(this.prisma, fy.id, fundId, { kinds: ['EXPENSE'], fromAd: fromBs ? adDate(fromBs) : undefined, toAd: toBs ? adDate(toBs) : undefined });
    const ids = new Set([...alloc.keys(), ...spent.keys()]);
    const heads = await this.prisma.ledgerAccount.findMany({ where: { id: { in: [...ids] } }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] });
    let tA = 0n;
    let tS = 0n;
    const rows = heads.map((h, i) => {
      const allocated = alloc.get(h.id) ?? 0n;
      const s = spent.get(h.id) ?? 0n;
      tA += allocated;
      tS += s;
      return { sn: i + 1, accountId: h.id, code: h.code, nameNe: h.nameNe, nameEn: h.nameEn, allocated, spent: s, saving: allocated - s };
    });
    return {
      org: { nameNe: org.nameNe, nameEn: org.nameEn, districtNe: org.districtNe, districtEn: org.districtEn, addressNe: org.addressNe, addressEn: org.addressEn },
      fiscalYear: { id: fy.id, code: fy.code },
      fund,
      fromBs: fromBs ?? null,
      toBs: toBs ?? null,
      rows,
      totals: { allocated: tA, spent: tS, saving: tA - tS },
    };
  }

  /**
   * Daily money flow per fund (approved vouchers only) for the trend charts:
   * expense = net budget expense, paid = net outflow from bank + cash, tds = TDS withheld.
   * The client buckets these into BS months or weeks; amounts stay exact (paisa).
   */
  async trend(actor: Actor, fiscalYearId: string, fundId: string | null) {
    const { fy } = await this.scope(actor, fundId, fiscalYearId);
    const vouchers = await this.prisma.voucher.findMany({
      where: { orgId: actor.orgId, fiscalYearId: fy.id, status: 'APPROVED', ...(fundId ? { fundId } : {}) },
      select: { dateBs: true, fundId: true, mode: true, lines: { select: { side: true, accountKind: true, accountId: true, amount: true } } },
      orderBy: { dateAd: 'asc' },
    });
    const days = new Map<string, { dateBs: string; fundId: string; expense: bigint; paid: bigint; tds: bigint; income: bigint }>();
    for (const v of vouchers) {
      const key = `${v.dateBs}|${v.fundId}`;
      const d = days.get(key) ?? { dateBs: v.dateBs, fundId: v.fundId, expense: 0n, paid: 0n, tds: 0n, income: 0n };
      const c = cashBookColumns(v.lines);
      d.expense += c.budgetExpense;
      // Money received as income is not a negative payment: it is its own series.
      if (v.mode === 'RECEIPT') d.income += c.bankDr - c.bankCr + c.cashDr - c.cashCr;
      else d.paid += c.bankCr - c.bankDr + c.cashCr - c.cashDr;
      for (const l of v.lines) if (l.accountKind === 'TDS_PAYABLE' && l.side === 'CR') d.tds += l.amount;
      days.set(key, d);
    }
    const alloc = fundId ? [...(await allocations(this.prisma, fy.id, fundId)).values()].reduce((s, x) => s + x, 0n) : null;
    return { fiscalYear: { id: fy.id, code: fy.code, startYear: fy.startYear, startBs: fy.startBs, endBs: fy.endBs }, allocated: alloc, days: [...days.values()] };
  }

  /**
   * आम्दानी of one source (आन्तरिक/अनुदान) for the fiscal year: every income head of that source with
   * its approved and pending (submitted/draft) receipts, and the income vouchers of both its funds.
   */
  async income(actor: Actor, source: 'INTERNAL' | 'GRANT', fiscalYearId: string) {
    const { fy } = await this.scope(actor, null, fiscalYearId);
    const funds = await this.prisma.fund.findMany({ where: { orgId: actor.orgId, source } });
    const heads = await this.prisma.ledgerAccount.findMany({ where: { orgId: actor.orgId, kind: 'REVENUE', source }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] });
    const vouchers = await this.prisma.voucher.findMany({
      where: { orgId: actor.orgId, fiscalYearId: fy.id, fundId: { in: funds.map((f) => f.id) }, mode: 'RECEIPT' },
      include: { lines: true, payees: { orderBy: { sn: 'asc' } }, fund: { select: { id: true, source: true, nature: true } } },
      orderBy: [{ dateAd: 'desc' }, { createdAt: 'desc' }],
    });
    const received = new Map<string, bigint>();
    const pending = new Map<string, bigint>();
    const rows = vouchers.map((v) => {
      const line = v.lines.find((l) => l.accountKind === 'REVENUE');
      const deposit = v.lines.find((l) => l.side === 'DR');
      if (line && (v.status === 'APPROVED' || v.status === 'SUBMITTED' || v.status === 'DRAFT')) {
        const m = v.status === 'APPROVED' ? received : pending;
        m.set(line.accountId, (m.get(line.accountId) ?? 0n) + line.amount);
      }
      return {
        id: v.id, number: v.number, dateBs: v.dateBs, status: v.status, rejectComment: v.rejectComment, narration: v.narration, amount: v.totalAmount,
        fund: v.fund, accountId: line?.accountId ?? null, depositTo: deposit?.accountKind ?? 'BANK',
        receivedFrom: v.payees[0]?.name ?? '', receiptNo: v.payees[0]?.billNo ?? '',
      };
    });
    const sum = (m: Map<string, bigint>) => [...m.values()].reduce((s, x) => s + x, 0n);
    return {
      fiscalYear: { id: fy.id, code: fy.code },
      funds,
      heads: heads.map((h) => ({ id: h.id, code: h.code, nameNe: h.nameNe, nameEn: h.nameEn, active: h.active, received: received.get(h.id) ?? 0n, pending: pending.get(h.id) ?? 0n })),
      totals: { received: sum(received), pending: sum(pending) },
      vouchers: rows,
    };
  }

  /**
   * Balance of every account at the start of the period: opening balances (मौज्दात जिम्मेवारी) plus
   * approved movements before `fromAd`. DR positive. fundId null = all funds.
   */
  private async periodOpenings(fiscalYearId: string, fundId: string | null, fromAd?: Date) {
    const open = await openings(this.prisma, fiscalYearId, fundId);
    if (fromAd) {
      const before = await netByAccount(this.prisma, fiscalYearId, fundId, { toAd: new Date(fromAd.getTime() - 86400000) });
      for (const [id, n] of before) open.set(id, (open.get(id) ?? 0n) + n);
    }
    return open;
  }

  private async accountsById(orgId: string, ids: Iterable<string>) {
    const accounts = await this.prisma.ledgerAccount.findMany({ where: { orgId, id: { in: [...ids] } } });
    const kindOrder = ['BANK', 'CASH', 'ADVANCE', 'DEPOSIT', 'TDS_PAYABLE', 'REVENUE', 'EXPENSE', 'OTHER'];
    return accounts.sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.sortOrder - b.sortOrder || a.code.localeCompare(b.code) || a.activityNo.localeCompare(b.activityNo));
  }

  /**
   * साधारण खाता (General Ledger). Every line of every APPROVED (posted) voucher is a ledger entry,
   * grouped by account in date order, with opening balance, running balance and closing balance.
   * Derived from the voucher lines themselves, so it can never drift from the vouchers.
   */
  async generalLedger(actor: Actor, fundId: string | null, fiscalYearId: string, fromBs?: string, toBs?: string, accountId?: string) {
    const { fy, fund } = await this.scope(actor, fundId, fiscalYearId);
    const fromAd = fromBs ? adDate(fromBs) : undefined;
    const toAd = toBs ? adDate(toBs) : undefined;
    const open = await this.periodOpenings(fy.id, fundId, fromAd);
    const lines = await this.prisma.voucherLine.findMany({
      where: {
        ...(accountId ? { accountId } : {}),
        voucher: {
          orgId: actor.orgId, fiscalYearId: fy.id, status: 'APPROVED', ...(fundId ? { fundId } : {}),
          dateAd: { ...(fromAd ? { gte: fromAd } : {}), ...(toAd ? { lte: toAd } : {}) },
        },
      },
      include: { voucher: { select: { id: true, number: true, dateBs: true, narration: true, type: true, fund: { select: { source: true, nature: true } }, lines: { select: { accountId: true, accountKind: true } } } } },
      orderBy: [{ voucher: { dateAd: 'asc' } }, { voucher: { number: 'asc' } }, { lineNo: 'asc' }],
    });
    const ids = new Set(lines.map((l) => l.accountId));
    for (const [id, amt] of open) if (amt !== 0n && (!accountId || id === accountId)) ids.add(id);
    const accounts = await this.accountsById(actor.orgId, ids);

    const heads = await voucherHeads(this.prisma, [...new Map(lines.map((l) => [l.voucher.id, l.voucher])).values()]);
    const byAccount = new Map<string, typeof lines>();
    for (const l of lines) byAccount.set(l.accountId, [...(byAccount.get(l.accountId) ?? []), l]);
    let gDr = 0n;
    let gCr = 0n;
    const ledgers = accounts.map((a) => {
      const opening = open.get(a.id) ?? 0n;
      let bal = opening;
      let dr = 0n;
      let cr = 0n;
      const entries = (byAccount.get(a.id) ?? []).map((l) => {
        const debit = l.side === 'DR' ? l.amount : 0n;
        const credit = l.side === 'CR' ? l.amount : 0n;
        dr += debit;
        cr += credit;
        bal += debit - credit;
        return {
          lineId: l.id, voucherId: l.voucher.id, number: l.voucher.number, dateBs: l.voucher.dateBs, heads: heads.get(l.voucher.id) ?? [], narration: l.voucher.narration,
          voucherType: l.voucher.type, fund: l.voucher.fund, activityNo: l.activityNo, debit, credit, balance: bal,
        };
      });
      gDr += dr;
      gCr += cr;
      return { account: { id: a.id, kind: a.kind, code: a.code, activityNo: a.activityNo, nameNe: a.nameNe, nameEn: a.nameEn }, opening, entries, totals: { debit: dr, credit: cr }, closing: bal };
    });
    return { fiscalYear: { id: fy.id, code: fy.code }, fund, fromBs: fromBs ?? null, toBs: toBs ?? null, ledgers, totals: { debit: gDr, credit: gCr } };
  }

  /**
   * परीक्षण मौज्दात (Trial Balance): opening, period debit/credit and closing balance of every account.
   * Opening balances of bank/cash have no voucher counterpart, so they are balanced by one computed
   * row, "अघिल्लो वर्षबाट सारेको कोष" (accumulated fund brought forward) = −Σ opening balances.
   */
  async trialBalance(actor: Actor, fundId: string | null, fiscalYearId: string, fromBs?: string, toBs?: string) {
    const { fy, fund } = await this.scope(actor, fundId, fiscalYearId);
    const fromAd = fromBs ? adDate(fromBs) : undefined;
    const toAd = toBs ? adDate(toBs) : undefined;
    const open = await this.periodOpenings(fy.id, fundId, fromAd);
    const rows = await this.prisma.$queryRaw<{ accountId: string; dr: bigint; cr: bigint }[]>`
      SELECT l."accountId",
        SUM(CASE WHEN l.side = 'DR' THEN l.amount ELSE 0 END)::bigint AS dr,
        SUM(CASE WHEN l.side = 'CR' THEN l.amount ELSE 0 END)::bigint AS cr
      FROM "VoucherLine" l JOIN "Voucher" v ON v.id = l."voucherId"
      WHERE v.status = 'APPROVED' AND v."orgId" = ${actor.orgId} AND v."fiscalYearId" = ${fy.id}
        ${fundId ? Prisma.sql`AND v."fundId" = ${fundId}` : Prisma.empty}
        ${fromAd ? Prisma.sql`AND v."dateAd" >= ${fromAd}` : Prisma.empty}
        ${toAd ? Prisma.sql`AND v."dateAd" <= ${toAd}` : Prisma.empty}
      GROUP BY l."accountId"`;
    const move = new Map(rows.map((r) => [r.accountId, { dr: BigInt(r.dr), cr: BigInt(r.cr) }]));
    const ids = new Set([...move.keys(), ...[...open].filter(([, v]) => v !== 0n).map(([k]) => k)]);
    const accounts = await this.accountsById(actor.orgId, ids);

    const split = (n: bigint) => ({ dr: n > 0n ? n : 0n, cr: n < 0n ? -n : 0n });
    const t = { openDr: 0n, openCr: 0n, debit: 0n, credit: 0n, closeDr: 0n, closeCr: 0n };
    const out = accounts.map((a, i) => {
      const o = open.get(a.id) ?? 0n;
      const m = move.get(a.id) ?? { dr: 0n, cr: 0n };
      const c = o + m.dr - m.cr;
      const os = split(o);
      const cs = split(c);
      t.openDr += os.dr; t.openCr += os.cr; t.debit += m.dr; t.credit += m.cr; t.closeDr += cs.dr; t.closeCr += cs.cr;
      return {
        sn: i + 1, accountId: a.id, kind: a.kind, code: a.code, activityNo: a.activityNo, nameNe: a.nameNe, nameEn: a.nameEn,
        openDr: os.dr, openCr: os.cr, debit: m.dr, credit: m.cr, closeDr: cs.dr, closeCr: cs.cr,
      };
    });
    // Accumulated fund: balances the opening balances (it does not move during the year).
    const netOpen = [...open.values()].reduce((s, v) => s + v, 0n);
    let accumulated = null;
    if (netOpen !== 0n) {
      const s = split(-netOpen);
      accumulated = { openDr: s.dr, openCr: s.cr, debit: 0n, credit: 0n, closeDr: s.dr, closeCr: s.cr };
      t.openDr += s.dr; t.openCr += s.cr; t.closeDr += s.dr; t.closeCr += s.cr;
    }
    return {
      fiscalYear: { id: fy.id, code: fy.code }, fund, fromBs: fromBs ?? null, toBs: toBs ?? null,
      rows: out, accumulated, totals: t,
      balanced: t.openDr === t.openCr && t.debit === t.credit && t.closeDr === t.closeCr,
    };
  }

  /** Home/fund cards: budget, spending, income, bank share, workflow counts and pending TDS per fund. */
  async fundSummaries(actor: Actor, fiscalYearId: string) {
    const funds = await this.prisma.fund.findMany({ where: { orgId: actor.orgId } });
    const bankAccs = await this.prisma.ledgerAccount.findMany({ where: { orgId: actor.orgId, kind: 'BANK' }, select: { id: true } });
    const out = [];
    for (const f of funds) {
      const alloc = await allocations(this.prisma, fiscalYearId, f.id);
      const spent = await netByAccount(this.prisma, fiscalYearId, f.id, { kinds: ['EXPENSE'] });
      const revenue = await netByAccount(this.prisma, fiscalYearId, f.id, { kinds: ['REVENUE'] });
      const open = await openings(this.prisma, fiscalYearId, f.id);
      const bankNet = await netByAccount(this.prisma, fiscalYearId, f.id, { kinds: ['BANK'] });
      const bank = bankAccs.reduce((s, a) => s + (open.get(a.id) ?? 0n) + (bankNet.get(a.id) ?? 0n), 0n);
      const counts = await this.prisma.voucher.groupBy({ by: ['status'], where: { fundId: f.id, fiscalYearId }, _count: true });
      const rejected = await this.prisma.voucher.count({ where: { fundId: f.id, fiscalYearId, status: 'DRAFT', rejectComment: { not: null } } });
      const deposited = (await this.prisma.voucher.findMany({ where: { fundId: f.id, mode: 'TAX_DEPOSIT', status: 'APPROVED' }, select: { id: true } })).map((x) => x.id);
      const tds = await this.prisma.voucherPayee.aggregate({
        where: { tds: { gt: 0 }, voucher: { fundId: f.id, fiscalYearId, status: 'APPROVED' }, OR: [{ depositVoucherId: null }, { depositVoucherId: { notIn: deposited } }] },
        _sum: { tds: true },
      });
      const sum = (m: Map<string, bigint>) => [...m.values()].reduce((s, v) => s + v, 0n);
      out.push({
        fund: f,
        allocated: sum(alloc),
        spent: sum(spent),
        income: -sum(revenue), // income heads carry a credit balance
        bank,
        pendingTds: tds._sum.tds ?? 0n,
        counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
        rejected,
      });
    }
    return out;
  }
}
