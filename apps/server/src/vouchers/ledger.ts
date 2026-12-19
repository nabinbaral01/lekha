import { Prisma } from '@prisma/client';
import type { Tx } from '../prisma.service';

/**
 * Ledger queries. Books are never stored separately: they are always derived from APPROVED
 * voucher lines, so a voucher entry is the single source of truth for every book and report.
 */

interface DateRange {
  fromAd?: Date;
  toAd?: Date;
}

function dateFilter(r: DateRange) {
  return Prisma.sql`${r.fromAd ? Prisma.sql`AND v."dateAd" >= ${r.fromAd}` : Prisma.empty} ${r.toAd ? Prisma.sql`AND v."dateAd" <= ${r.toAd}` : Prisma.empty}`;
}

/** One fund, several together, or null = all funds (shared bank account). */
export type FundScope = string | string[] | null;

/** Net (DR − CR) of approved lines per account. */
export async function netByAccount(
  tx: Tx,
  fiscalYearId: string,
  fundId: FundScope,
  opts: DateRange & { kinds?: string[]; accountIds?: string[]; excludeVoucherId?: string } = {},
): Promise<Map<string, bigint>> {
  const rows = await tx.$queryRaw<{ accountId: string; net: bigint }[]>`
    SELECT l."accountId", SUM(CASE WHEN l.side = 'DR' THEN l.amount ELSE -l.amount END)::bigint AS net
    FROM "VoucherLine" l JOIN "Voucher" v ON v.id = l."voucherId"
    WHERE v.status = 'APPROVED' AND v."fiscalYearId" = ${fiscalYearId}
      ${fundId ? Prisma.sql`AND v."fundId" IN (${Prisma.join([fundId].flat())})` : Prisma.empty}
      ${opts.kinds?.length ? Prisma.sql`AND l."accountKind"::text IN (${Prisma.join(opts.kinds)})` : Prisma.empty}
      ${opts.accountIds?.length ? Prisma.sql`AND l."accountId" IN (${Prisma.join(opts.accountIds)})` : Prisma.empty}
      ${opts.excludeVoucherId ? Prisma.sql`AND v.id <> ${opts.excludeVoucherId}` : Prisma.empty}
      ${dateFilter(opts)}
    GROUP BY l."accountId"`;
  return new Map(rows.map((r) => [r.accountId, BigInt(r.net)]));
}

/** Net expense per head for vouchers in the given statuses (used for pending/committed budget). */
export async function expenseByStatus(tx: Tx, fiscalYearId: string, fundId: string, statuses: string[], excludeVoucherId?: string) {
  const rows = await tx.$queryRaw<{ accountId: string; net: bigint }[]>`
    SELECT l."accountId", SUM(CASE WHEN l.side = 'DR' THEN l.amount ELSE -l.amount END)::bigint AS net
    FROM "VoucherLine" l JOIN "Voucher" v ON v.id = l."voucherId"
    WHERE v."fiscalYearId" = ${fiscalYearId} AND v."fundId" = ${fundId} AND l."accountKind" = 'EXPENSE'
      AND v.status::text IN (${Prisma.join(statuses)})
      ${excludeVoucherId ? Prisma.sql`AND v.id <> ${excludeVoucherId}` : Prisma.empty}
    GROUP BY l."accountId"`;
  return new Map(rows.map((r) => [r.accountId, BigInt(r.net)]));
}

/** Appropriation per head = SUM of budget entries (appropriation, transfers, additions, reductions). */
export async function allocations(tx: Tx, fiscalYearId: string, fundId: string): Promise<Map<string, bigint>> {
  const rows = await tx.budgetEntry.groupBy({ by: ['accountId'], where: { fiscalYearId, fundId }, _sum: { amount: true } });
  return new Map(rows.map((r) => [r.accountId, r._sum.amount ?? 0n]));
}

/** Opening balances (DR positive) per account. */
export async function openings(tx: Tx, fiscalYearId: string, fundId: FundScope): Promise<Map<string, bigint>> {
  const rows = await tx.openingBalance.groupBy({
    by: ['accountId'],
    where: { fiscalYearId, ...(fundId ? { fundId: { in: [fundId].flat() } } : {}) },
    _sum: { amount: true },
  });
  return new Map(rows.map((r) => [r.accountId, r._sum.amount ?? 0n]));
}

export interface HeadName {
  code: string;
  activityNo: string;
  nameNe: string;
  nameEn: string;
}

/**
 * What each voucher is for, to show beside its description: its expense heads; for income its income head;
 * otherwise the account that is neither bank nor cash (TDS on a tax deposit, advance...). Keyed by voucher id.
 */
export async function voucherHeads(tx: Tx, vouchers: { id: string; lines: { accountId: string; accountKind: string }[] }[]): Promise<Map<string, HeadName[]>> {
  const ids = new Map<string, string[]>();
  for (const v of vouchers) {
    const of = (want: (kind: string) => boolean) => [...new Set(v.lines.filter((l) => want(l.accountKind)).map((l) => l.accountId))];
    const expense = of((k) => k === 'EXPENSE');
    const income = of((k) => k === 'REVENUE');
    ids.set(v.id, expense.length ? expense : income.length ? income : of((k) => k !== 'BANK' && k !== 'CASH'));
  }
  const accounts = await tx.ledgerAccount.findMany({ where: { id: { in: [...new Set([...ids.values()].flat())] } }, select: { id: true, code: true, activityNo: true, nameNe: true, nameEn: true } });
  const byId = new Map(accounts.map(({ id, ...a }) => [id, a]));
  return new Map([...ids].map(([id, list]) => [id, list.flatMap((x) => byId.get(x) ?? [])]));
}

/** Current balance of one account across ALL funds (the bank account is shared). */
export async function accountBalance(tx: Tx, fiscalYearId: string, accountId: string): Promise<bigint> {
  const open = (await openings(tx, fiscalYearId, null)).get(accountId) ?? 0n;
  const net = (await netByAccount(tx, fiscalYearId, null, { accountIds: [accountId] })).get(accountId) ?? 0n;
  return open + net;
}
