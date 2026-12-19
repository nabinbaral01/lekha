import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { BS_MONTHS_NE, parseBs, toDecimalString } from '@pa/core';
import { PrismaService, type Tx } from '../prisma.service';
import { depositNarration } from '../vouchers/numbering';
import { AuditService } from '../audit/audit.service';
import { Actor, CurrentActor, Roles } from '../common/actor';
import { parse } from '../common/zod';
import { assertPassword } from '../auth/auth.service';
import { AppError, Conflict, NotFound } from '../common/errors';

type Row = Record<string, unknown>;
interface Snapshot {
  vouchers: (Row & { id: string; fundId: string; fiscalYearId: string; number: number | null; dateBs: string; status: string; mode: string; narration: string; totalAmount: string; lines: Row[]; payees: Row[]; attachments: Row[]; newNumber?: number; newNarration?: string })[];
  counters: { fundId: string; fiscalYearId: string; nextNumber: number }[];
}

/** Plain JSON with money kept as whole paisa (the global BigInt toJSON would write rupees). */
const toPlain = (v: unknown): unknown => {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(toPlain);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toPlain(x)]));
  return v;
};

const bigFields = (model: string) => new Set(Prisma.dmmf.datamodel.models.find((m) => m.name === model)!.fields.filter((f) => f.type === 'BigInt').map((f) => f.name));
const fromPlain = (model: string, rows: Row[]) => {
  const big = bigFields(model);
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, big.has(k) && v !== null ? BigInt(v as string) : v]))) as never;
};

/** Accounts and payees these vouchers need. */
const refs = (vouchers: { lines: Row[]; payees: Row[] }[]) => [...new Set(vouchers.flatMap((v) => [...v.lines.map((l) => l.accountId as string), ...v.payees.flatMap((p) => (p.payeeId as string | null) ?? [])]))];

/** For each voucher, every voucher that must move with it (itself included): payments and their tax deposits,
 * advances and their settlements. */
function linked(vouchers: Snapshot['vouchers']): Map<string, string[]> {
  const group = new Map(vouchers.map((v) => [v.id, [v.id]]));
  for (const v of vouchers) {
    for (const other of [...v.payees.map((p) => p.depositVoucherId as string | null), v.reversalOfId as string | null, (v.advanceId as string | null | undefined) ?? null]) {
      const [x, y] = [group.get(v.id)!, other ? group.get(other) : undefined];
      if (!y || x === y) continue;
      x.push(...y);
      for (const m of y) group.set(m, x);
    }
  }
  return group;
}

const LONG = { maxWait: 10000, timeout: 25000 };

/** Settings → start afresh: empties the books into a recycle bin, from which they can be put back. */
@Controller('recycle-bin')
@Roles('SUPER_ADMIN')
export class RecycleController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Get()
  async list(@CurrentActor() a: Actor) {
    const [current, batches] = await Promise.all([
      this.prisma.voucher.count({ where: { orgId: a.orgId } }),
      this.prisma.recycleBatch.findMany({ where: { orgId: a.orgId }, orderBy: { removedAt: 'desc' }, select: { id: true, removedBy: true, removedAt: true, voucherCount: true, partial: true } }),
    ]);
    return { current, batches };
  }

  @Get(':id')
  async view(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) {
    const { vouchers } = (await this.batch(this.prisma, a, id)).data as unknown as Snapshot;
    const groups = linked(vouchers);
    return vouchers
      .map((v) => ({ id: v.id, group: groups.get(v.id)!, fundId: v.fundId, number: v.number, dateBs: v.dateBs, status: v.status, narration: v.narration, totalAmount: toDecimalString(BigInt(v.totalAmount)) }))
      .sort((x, y) => x.fundId.localeCompare(y.fundId) || x.dateBs.localeCompare(y.dateBs) || (x.number ?? 1e9) - (y.number ?? 1e9));
  }

  /** Moves every voucher to the bin and restarts numbering. Budgets, opening balances, heads, payees and users are not touched. */
  @Post()
  async clear(@CurrentActor() a: Actor, @Body() body: unknown) {
    const { password } = parse(z.object({ password: z.string().max(200) }), body);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: a.userId } });
    await assertPassword(this.prisma, a.userId, password);
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, a);
      const vouchers = await tx.voucher.findMany({ where: { orgId: a.orgId }, include: { lines: true, payees: true, attachments: true } });
      if (!vouchers.length) throw new AppError('BIN_NOTHING_TO_CLEAR');
      await this.assertOpen(tx, vouchers);
      const funds = await tx.fund.findMany({ where: { orgId: a.orgId }, select: { id: true } });
      const ofOrg = { fundId: { in: funds.map((f) => f.id) } };
      const counters = await tx.voucherCounter.findMany({ where: ofOrg });
      const ids = vouchers.map((v) => v.id);
      const batch = await tx.recycleBatch.create({
        data: { orgId: a.orgId, removedById: a.userId, removedBy: user.fullName, voucherCount: ids.length, refIds: refs(vouchers), data: toPlain({ vouchers, counters }) as Prisma.InputJsonValue },
        select: { id: true },
      });
      const { count } = await tx.voucher.deleteMany({ where: { id: { in: ids } } });
      // A voucher saved by someone else in this very moment: stop rather than leave the books half empty.
      if (count !== ids.length || (await tx.voucher.count({ where: { orgId: a.orgId } }))) throw Conflict('VOUCHER_STALE');
      await tx.voucherCounter.deleteMany({ where: ofOrg });
      await this.audit.record(tx, a, 'CLEAR_VOUCHERS', 'RecycleBin', batch.id, { count, ids }, { count: 0 });
      return { id: batch.id, count };
    }, LONG);
  }

  /**
   * Whole batch: back exactly as it was; refused if new vouchers already took its numbers.
   * Chosen vouchers (ids), or what is left of a batch after that: finalised ones get the next free numbers, so the
   * series has no gaps. A payment and the voucher that deposited its TDS always come back together.
   */
  @Post(':id/restore')
  restore(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { ids } = parse(z.object({ ids: z.array(z.string().uuid()).min(1).max(50000).optional() }), body ?? {});
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, a);
      const batch = await this.batch(tx, a, id);
      const snap = batch.data as unknown as Snapshot;
      const groups = linked(snap.vouchers);
      const wanted = ids && new Set(ids.flatMap((x) => groups.get(x) ?? []));
      if (wanted && ids.some((x) => !groups.has(x))) throw Conflict('VOUCHER_STALE');
      const vouchers = wanted ? snap.vouchers.filter((v) => wanted.has(v.id)) : snap.vouchers;
      const rest = wanted ? snap.vouchers.filter((v) => !wanted.has(v.id)) : [];
      await this.assertOpen(tx, vouchers);

      const renumbered: { id: string; from: number; to: number }[] = [];
      if (ids || batch.partial) await this.renumber(tx, vouchers, renumbered);
      else await this.keepNumbers(tx, vouchers, snap.counters);

      await tx.voucher.createMany({ data: fromPlain('Voucher', vouchers.map(({ lines: _l, payees: _p, attachments: _a, ...v }) => v)) });
      await tx.voucherLine.createMany({ data: fromPlain('VoucherLine', vouchers.flatMap((v) => v.lines)) });
      await tx.voucherPayee.createMany({ data: fromPlain('VoucherPayee', vouchers.flatMap((v) => v.payees)) });
      await tx.attachment.createMany({ data: fromPlain('Attachment', vouchers.flatMap((v) => v.attachments)) });
      if (rest.length) await tx.recycleBatch.update({ where: { id }, data: { partial: true, voucherCount: rest.length, refIds: refs(rest), data: { vouchers: rest, counters: snap.counters } as unknown as Prisma.InputJsonValue } });
      else await tx.recycleBatch.delete({ where: { id } });
      await this.audit.record(tx, a, 'RESTORE_VOUCHERS', 'RecycleBin', id, undefined, { count: vouchers.length, ids: vouchers.map((v) => v.id), left: rest.length, renumbered });
      return { count: vouchers.length, left: rest.length };
    }, LONG);
  }

  private async keepNumbers(tx: Tx, vouchers: Snapshot['vouchers'], counters: Snapshot['counters']) {
    for (const c of counters) {
      const key = { fundId: c.fundId, fiscalYearId: c.fiscalYearId };
      const numbered = vouchers.some((v) => v.fundId === c.fundId && v.fiscalYearId === c.fiscalYearId && v.number !== null);
      if (numbered && (await tx.voucher.count({ where: { ...key, number: { not: null } } }))) throw Conflict('BIN_NUMBERS_TAKEN');
      const now = await tx.voucherCounter.findUnique({ where: { fundId_fiscalYearId: key } });
      const nextNumber = Math.max(c.nextNumber, now?.nextNumber ?? 1);
      await tx.voucherCounter.upsert({ where: { fundId_fiscalYearId: key }, create: { ...key, nextNumber }, update: { nextNumber } });
    }
  }

  /** Next free numbers, in the old order. The automatic text of a tax deposit names its payment's number, so it follows. */
  private async renumber(tx: Tx, vouchers: Snapshot['vouchers'], log: { id: string; from: number; to: number }[]) {
    const next = new Map<string, number>();
    const sorted = vouchers.filter((v) => v.number !== null).sort((x, y) => x.number! - y.number!);
    for (const v of sorted) {
      const key = { fundId: v.fundId, fiscalYearId: v.fiscalYearId };
      const k = v.fundId + v.fiscalYearId;
      const n = next.get(k) ?? (await tx.voucherCounter.findUnique({ where: { fundId_fiscalYearId: key } }))?.nextNumber ?? 1;
      next.set(k, n + 1);
      if (n !== v.number) log.push({ id: v.id, from: v.number!, to: n });
      for (const d of vouchers) if (d.mode === 'TAX_DEPOSIT' && d.narration === depositNarration(v.number!) && v.payees.some((p) => p.depositVoucherId === d.id)) d.newNarration = depositNarration(n);
      v.newNumber = n;
      await tx.voucherCounter.upsert({ where: { fundId_fiscalYearId: key }, create: { ...key, nextNumber: n + 1 }, update: { nextNumber: n + 1 } });
    }
    for (const v of vouchers) {
      if (v.newNumber) v.number = v.newNumber;
      if (v.newNarration) v.narration = v.newNarration;
      delete v.newNumber;
      delete v.newNarration;
    }
  }

  /** The lock finalising takes, so no voucher gets a number while the books are being emptied or refilled. */
  private lock(tx: Tx, a: Actor) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'approve:' + a.orgId}))`;
  }

  private async batch(tx: Tx, a: Actor, id: string) {
    const b = await tx.recycleBatch.findFirst({ where: { id, orgId: a.orgId } });
    if (!b) throw NotFound();
    return b;
  }

  /** Closed years and locked months are final: they must be reopened first. */
  private async assertOpen(tx: Tx, vouchers: { fiscalYearId: string; dateBs: string }[]) {
    const years = await tx.fiscalYear.findMany({ where: { id: { in: [...new Set(vouchers.map((v) => v.fiscalYearId))] } }, include: { periodLocks: true } });
    for (const y of years) {
      if (y.closed) throw new AppError('FISCAL_YEAR_CLOSED', { fy: y.code });
      for (const l of y.periodLocks) {
        const hit = vouchers.some((v) => v.fiscalYearId === y.id && parseBs(v.dateBs).y === l.bsYear && parseBs(v.dateBs).m === l.bsMonth);
        if (hit) throw new AppError('PERIOD_LOCKED', { month: `${BS_MONTHS_NE[l.bsMonth - 1]} ${l.bsYear}` });
      }
    }
  }
}
