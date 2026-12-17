import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { z } from 'zod';
import { BS_MONTHS_NE, parseBs, toDecimalString } from '@pa/core';
import { PrismaService, type Tx } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { Actor, CurrentActor, Roles } from '../common/actor';
import { parse } from '../common/zod';
import { AppError, Conflict, NotFound } from '../common/errors';

type Row = Record<string, unknown>;
interface Snapshot {
  vouchers: (Row & { id: string; fundId: string; fiscalYearId: string; number: number | null; dateBs: string; status: string; narration: string; totalAmount: string; lines: Row[]; payees: Row[]; attachments: Row[] })[];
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
      this.prisma.recycleBatch.findMany({ where: { orgId: a.orgId }, orderBy: { removedAt: 'desc' }, select: { id: true, removedBy: true, removedAt: true, voucherCount: true } }),
    ]);
    return { current, batches };
  }

  @Get(':id')
  async view(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) {
    const { vouchers } = (await this.batch(this.prisma, a, id)).data as unknown as Snapshot;
    return vouchers
      .map((v) => ({ id: v.id, fundId: v.fundId, number: v.number, dateBs: v.dateBs, status: v.status, narration: v.narration, totalAmount: toDecimalString(BigInt(v.totalAmount)) }))
      .sort((x, y) => x.fundId.localeCompare(y.fundId) || x.dateBs.localeCompare(y.dateBs) || (x.number ?? 1e9) - (y.number ?? 1e9));
  }

  /** Moves every voucher to the bin and restarts numbering. Budgets, opening balances, heads, payees and users are not touched. */
  @Post()
  async clear(@CurrentActor() a: Actor, @Body() body: unknown) {
    const { password } = parse(z.object({ password: z.string().max(200) }), body);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: a.userId } });
    if (!(await bcrypt.compare(password, user.passwordHash))) throw new AppError('PASSWORD_CURRENT_WRONG');
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, a);
      const vouchers = await tx.voucher.findMany({ where: { orgId: a.orgId }, include: { lines: true, payees: true, attachments: true } });
      if (!vouchers.length) throw new AppError('BIN_NOTHING_TO_CLEAR');
      await this.assertOpen(tx, vouchers);
      const funds = await tx.fund.findMany({ where: { orgId: a.orgId }, select: { id: true } });
      const ofOrg = { fundId: { in: funds.map((f) => f.id) } };
      const counters = await tx.voucherCounter.findMany({ where: ofOrg });
      const ids = vouchers.map((v) => v.id);
      const refIds = [...new Set(vouchers.flatMap((v) => [...v.lines.map((l) => l.accountId), ...v.payees.flatMap((p) => p.payeeId ?? [])]))];
      const batch = await tx.recycleBatch.create({
        data: { orgId: a.orgId, removedById: a.userId, removedBy: user.fullName, voucherCount: ids.length, refIds, data: toPlain({ vouchers, counters }) as Prisma.InputJsonValue },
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

  /** Puts a batch back exactly as it was. Refused if a new voucher already took one of its numbers. */
  @Post(':id/restore')
  restore(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, a);
      const { vouchers, counters } = (await this.batch(tx, a, id)).data as unknown as Snapshot;
      await this.assertOpen(tx, vouchers);
      for (const c of counters) {
        const numbers = vouchers.filter((v) => v.fundId === c.fundId && v.fiscalYearId === c.fiscalYearId && v.number !== null).map((v) => v.number!);
        if (numbers.length && (await tx.voucher.count({ where: { fundId: c.fundId, fiscalYearId: c.fiscalYearId, number: { not: null } } }))) throw Conflict('BIN_NUMBERS_TAKEN');
      }
      await tx.voucher.createMany({ data: fromPlain('Voucher', vouchers.map(({ lines: _l, payees: _p, attachments: _a, ...v }) => v)) });
      await tx.voucherLine.createMany({ data: fromPlain('VoucherLine', vouchers.flatMap((v) => v.lines)) });
      await tx.voucherPayee.createMany({ data: fromPlain('VoucherPayee', vouchers.flatMap((v) => v.payees)) });
      await tx.attachment.createMany({ data: fromPlain('Attachment', vouchers.flatMap((v) => v.attachments)) });
      for (const c of counters) {
        const key = { fundId: c.fundId, fiscalYearId: c.fiscalYearId };
        const now = await tx.voucherCounter.findUnique({ where: { fundId_fiscalYearId: key } });
        const nextNumber = Math.max(c.nextNumber, now?.nextNumber ?? 1);
        await tx.voucherCounter.upsert({ where: { fundId_fiscalYearId: key }, create: { ...key, nextNumber }, update: { nextNumber } });
      }
      await tx.recycleBatch.delete({ where: { id } });
      await this.audit.record(tx, a, 'RESTORE_VOUCHERS', 'RecycleBin', id, undefined, { count: vouchers.length, ids: vouchers.map((v) => v.id) });
      return { count: vouchers.length };
    }, LONG);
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
