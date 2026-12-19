import type { Tx } from '../prisma.service';
import { netByAccount, openings } from './ledger';

/**
 * पेस्की. An ADVANCE voucher: Dr advance / Cr bank; not an expense yet. A SETTLEMENT voucher names the advance it
 * settles (advanceId): Dr expense, Dr bank (money returned) / Cr advance, Cr TDS, Cr bank (paid beyond the advance).
 * What is still with the person is always derived from approved vouchers, never stored.
 */
export async function settledOf(tx: Tx, advanceIds: string[], exceptVoucherId?: string) {
  const lines = await tx.voucherLine.findMany({
    where: { accountKind: 'ADVANCE', side: 'CR', voucher: { advanceId: { in: advanceIds }, status: 'APPROVED', ...(exceptVoucherId ? { id: { not: exceptVoucherId } } : {}) } },
    select: { amount: true, voucher: { select: { id: true, advanceId: true, number: true, dateBs: true, dateAd: true } } },
    orderBy: [{ voucher: { dateAd: 'asc' } }, { voucher: { number: 'asc' } }],
  });
  const out = new Map<string, { amount: bigint; settlements: { id: string; number: number | null; dateBs: string; dateAd: Date; amount: bigint }[] }>();
  for (const id of advanceIds) out.set(id, { amount: 0n, settlements: [] });
  for (const l of lines) {
    const a = out.get(l.voucher.advanceId!)!;
    const { advanceId: _, ...v } = l.voucher;
    a.amount += l.amount;
    a.settlements.push({ ...v, amount: l.amount });
  }
  return out;
}

/** Every advance of a fund that is still open, or that was given or settled in this fiscal year. */
export async function listAdvances(tx: Tx, orgId: string, fundId: string, fiscalYearId: string) {
  const given = await tx.voucher.findMany({
    where: { orgId, fundId, mode: 'ADVANCE', status: 'APPROVED' },
    select: { id: true, number: true, dateBs: true, dateAd: true, dueBs: true, narration: true, totalAmount: true, fiscalYearId: true, advanceHeadId: true, payees: { select: { payeeId: true, name: true }, take: 1 } },
    orderBy: [{ dateAd: 'asc' }, { number: 'asc' }],
  });
  const settled = await settledOf(tx, given.map((v) => v.id));
  const heads = new Map((await tx.ledgerAccount.findMany({ where: { id: { in: given.flatMap((v) => v.advanceHeadId ?? []) } }, select: { id: true, code: true, activityNo: true, nameNe: true, nameEn: true } })).map((h) => [h.id, h]));
  const thisYear = new Set((await tx.voucher.findMany({ where: { orgId, fundId, fiscalYearId, mode: 'SETTLEMENT', status: 'APPROVED' }, select: { advanceId: true } })).map((v) => v.advanceId));
  const advances = given
    .map(({ payees, totalAmount, advanceHeadId, fiscalYearId: fy, dateAd: _d, ...v }) => {
      const s = settled.get(v.id)!;
      return { ...v, fy, payeeId: payees[0]?.payeeId ?? null, name: payees[0]?.name ?? '', head: advanceHeadId ? heads.get(advanceHeadId) ?? null : null, amount: totalAmount, settled: s.amount, outstanding: totalAmount - s.amount, settlements: s.settlements.map(({ dateAd: _, ...x }) => x) };
    })
    .filter((v) => v.outstanding !== 0n || v.fy === fiscalYearId || thisYear.has(v.id));

  // Opening balance and debit/credit vouchers also use the advance account, but name no person: shown apart, so the page agrees with the ledger.
  const accounts = (await tx.ledgerAccount.findMany({ where: { orgId, kind: 'ADVANCE' }, select: { id: true } })).map((a) => a.id);
  const open = await openings(tx, fiscalYearId, fundId);
  const net = await netByAccount(tx, fiscalYearId, fundId, { kinds: ['ADVANCE'] });
  const tracked = await tx.voucherLine.groupBy({ by: ['side'], where: { accountKind: 'ADVANCE', voucher: { orgId, fundId, fiscalYearId, status: 'APPROVED', mode: { in: ['ADVANCE', 'SETTLEMENT'] } } }, _sum: { amount: true } });
  const side = (x: 'DR' | 'CR') => tracked.find((r) => r.side === x)?._sum.amount ?? 0n;
  const { startAd } = await tx.fiscalYear.findUniqueOrThrow({ where: { id: fiscalYearId }, select: { startAd: true } });
  const carried = given.filter((v) => v.dateAd < startAd).reduce((s, v) => s + v.totalAmount - settled.get(v.id)!.settlements.reduce((x, y) => (y.dateAd < startAd ? x + y.amount : x), 0n), 0n);
  const unnamed = accounts.reduce((s, id) => s + (open.get(id) ?? 0n) + (net.get(id) ?? 0n), 0n) - (side('DR') - side('CR')) - carried;
  return { advances, unnamed };
}
