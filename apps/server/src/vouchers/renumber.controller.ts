import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { BS_MONTHS_NE, parseBs } from '@pa/core';
import { PrismaService, type Tx } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { Actor, CurrentActor, Roles } from '../common/actor';
import { parse } from '../common/zod';
import { AppError, Conflict, NotFound } from '../common/errors';
import { depositNarration } from './numbering';

/**
 * Settings → voucher numbers: a voucher is numbered when it is finalised, so one entered late for an earlier date
 * gets a later number. This puts one fund's series for a year back into date order (same day: the old order).
 */
@Controller('funds/:fundId/renumber')
@Roles('SUPER_ADMIN')
export class RenumberController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Get()
  async preview(@CurrentActor() a: Actor, @Param('fundId', ParseUUIDPipe) fundId: string, @Query() q: unknown) {
    const { fy } = parse(z.object({ fy: z.string().uuid() }), q);
    return (await this.plan(this.prisma, a, fundId, fy)).map(({ id, dateBs, narration, totalAmount, from, to }) => ({ id, dateBs, narration, totalAmount, from, to }));
  }

  /** `changes` is what the user was shown: if the books moved since, nothing is renumbered. */
  @Post()
  apply(@CurrentActor() a: Actor, @Param('fundId', ParseUUIDPipe) fundId: string, @Body() body: unknown) {
    const p = parse(z.object({ fiscalYearId: z.string().uuid(), changes: z.array(z.object({ id: z.string().uuid(), to: z.number().int() })).min(1).max(50000) }), body);
    return this.prisma.$transaction(
      async (tx) => {
        // The lock finalising takes: no voucher may get a number meanwhile.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'approve:' + a.orgId}))`;
        const changes = (await this.plan(tx, a, fundId, p.fiscalYearId)).filter((c) => c.from !== c.to);
        const seen = new Map(p.changes.map((c) => [c.id, c.to]));
        if (changes.length !== seen.size || changes.some((c) => seen.get(c.id) !== c.to)) throw Conflict('VOUCHER_STALE');
        await this.assertOpen(tx, p.fiscalYearId, changes);

        // Two steps, because a number may not be used twice even for a moment.
        const ids = changes.map((c) => c.id);
        await tx.$executeRaw`
          UPDATE "Voucher" v SET number = -n.number, "updatedAt" = NOW() AT TIME ZONE 'UTC'
          FROM unnest(${ids}::text[], ${changes.map((c) => c.to)}::int[]) AS n(id, number) WHERE v.id = n.id`;
        await tx.$executeRaw`UPDATE "Voucher" SET number = -number WHERE id = ANY(${ids}::text[])`;
        // The automatic text of a tax deposit names its payment's number, so it follows.
        for (const c of changes) {
          const deposits = [...new Set(c.payees.flatMap((x) => x.depositVoucherId ?? []))];
          if (deposits.length) await tx.voucher.updateMany({ where: { id: { in: deposits }, mode: 'TAX_DEPOSIT', narration: depositNarration(c.from) }, data: { narration: depositNarration(c.to) } });
        }
        await this.audit.record(tx, a, 'RENUMBER', 'VoucherCounter', fundId, { fiscalYearId: p.fiscalYearId, numbers: changes.map((c) => ({ id: c.id, number: c.from })) }, { numbers: changes.map((c) => ({ id: c.id, number: c.to })) });
        return { count: changes.length };
      },
      { maxWait: 10000, timeout: 25000 },
    );
  }

  /** Every numbered voucher in date order with its present and its new number. The set of numbers stays the same. */
  private async plan(tx: Tx, a: Actor, fundId: string, fiscalYearId: string) {
    if (!(await tx.fund.count({ where: { id: fundId, orgId: a.orgId } }))) throw NotFound('FUND_NOT_FOUND');
    const vouchers = await tx.voucher.findMany({
      where: { orgId: a.orgId, fundId, fiscalYearId, number: { not: null } },
      orderBy: [{ dateAd: 'asc' }, { number: 'asc' }],
      select: { id: true, number: true, dateBs: true, narration: true, totalAmount: true, payees: { select: { depositVoucherId: true } } },
    });
    const numbers = vouchers.map((v) => v.number!).sort((x, y) => x - y);
    return vouchers.map((v, i) => ({ ...v, from: v.number!, to: numbers[i] }));
  }

  /** Closed years and locked months are final: their numbers may not move. */
  private async assertOpen(tx: Tx, fiscalYearId: string, changes: { dateBs: string }[]) {
    const year = await tx.fiscalYear.findUniqueOrThrow({ where: { id: fiscalYearId }, include: { periodLocks: true } });
    if (year.closed) throw new AppError('FISCAL_YEAR_CLOSED', { fy: year.code });
    for (const l of year.periodLocks)
      if (changes.some((c) => parseBs(c.dateBs).y === l.bsYear && parseBs(c.dateBs).m === l.bsMonth)) throw new AppError('PERIOD_LOCKED', { month: `${BS_MONTHS_NE[l.bsMonth - 1]} ${l.bsYear}` });
  }
}
