import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { fiscalMonths, isValidBs, parseBs, todayBs } from '@pa/core';
import { PrismaService, type Tx } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { Actor, CurrentActor, Roles } from '../common/actor';
import { parse, zAmount, zBsDate } from '../common/zod';
import { AppError, Conflict, NotFound } from '../common/errors';

const str = (max = 300) => z.string().trim().max(max);
const money = zAmount.refine((v) => v >= 0n, 'E_AMOUNT_INVALID');
const date = z.union([zBsDate, z.literal('')]);
const month = z.object({ y: z.coerce.number().int(), m: z.coerce.number().int().min(1).max(12) }).refine((x) => isValidBs({ y: x.y, m: x.m, d: 1 }), 'E_DATE_INVALID');
const categorySchema = z.object({ name: str(100).min(1) });
const workerSchema = z.object({
  categoryId: z.string().uuid(), name: str().min(1), post: str().default(''), phone: str(50).default(''), address: str().default(''), bankName: str().default(''), accountNo: str(50).default(''),
  monthly: money, joinedBs: date.default(''), note: str(1000).default(''), active: z.boolean().default(true),
});
const entrySchema = z.object({ workerId: z.string().uuid(), basic: money, allowance: money, deduction: money, paidOn: date, note: str(1000).default('') });

/** तलब: who works here, by category, and what each was paid each month. Deliberately not connected to the books. */
@Controller('salary')
export class SalaryController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Get()
  async all(@CurrentActor() a: Actor) {
    const [categories, workers] = await Promise.all([
      this.prisma.salaryCategory.findMany({ where: { orgId: a.orgId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.salaryWorker.findMany({ where: { orgId: a.orgId }, orderBy: [{ active: 'desc' }, { name: 'asc' }] }),
    ]);
    return { categories, workers };
  }

  /** The figures on the home page: this month. */
  @Get('summary')
  async summary(@CurrentActor() a: Actor) {
    const { y, m } = parseBs(todayBs());
    const [workers, rows] = await Promise.all([
      this.prisma.salaryWorker.count({ where: { orgId: a.orgId, active: true } }),
      this.prisma.salaryEntry.findMany({ where: { orgId: a.orgId, bsYear: y, bsMonth: m } }),
    ]);
    const net = (list: typeof rows) => list.reduce((s, r) => s + r.basic + r.allowance - r.deduction, 0n);
    return { workers, month: { y, m }, total: net(rows), paid: net(rows.filter((r) => r.paidOn)) };
  }

  /** Salaries of one fiscal year (Shrawan–Ashadh), for every worker. */
  @Get('entries')
  entries(@CurrentActor() a: Actor, @Query() q: unknown) {
    const { startYear } = parse(z.object({ startYear: z.coerce.number().int().min(2000).max(2100) }), q);
    return this.prisma.salaryEntry.findMany({ where: { orgId: a.orgId, OR: fiscalMonths(startYear).map(({ y, m }) => ({ bsYear: y, bsMonth: m })) } });
  }

  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Post('categories')
  addCategory(@CurrentActor() a: Actor, @Body() body: unknown) {
    const p = parse(categorySchema, body);
    return this.prisma.$transaction(async (tx) => {
      await this.assertFreeName(tx, a, p.name);
      const c = await tx.salaryCategory.create({ data: { ...p, orgId: a.orgId } });
      await this.audit.record(tx, a, 'CREATE', 'SalaryCategory', c.id, undefined, c);
      return c;
    });
  }

  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Patch('categories/:id')
  editCategory(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = parse(categorySchema, body);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.category(tx, a, id);
      await this.assertFreeName(tx, a, p.name, id);
      const after = await tx.salaryCategory.update({ where: { id }, data: p });
      await this.audit.record(tx, a, 'UPDATE', 'SalaryCategory', id, before, after);
      return after;
    });
  }

  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Delete('categories/:id')
  removeCategory(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.category(tx, a, id);
      if (await tx.salaryWorker.count({ where: { categoryId: id } })) throw Conflict('SALARY_CATEGORY_IN_USE');
      await tx.salaryCategory.delete({ where: { id } });
      await this.audit.record(tx, a, 'DELETE', 'SalaryCategory', id, before, undefined);
      return { ok: true };
    });
  }

  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Post('workers')
  addWorker(@CurrentActor() a: Actor, @Body() body: unknown) {
    const p = parse(workerSchema, body);
    return this.prisma.$transaction(async (tx) => {
      await this.category(tx, a, p.categoryId);
      const w = await tx.salaryWorker.create({ data: { ...p, orgId: a.orgId } });
      await this.audit.record(tx, a, 'CREATE', 'SalaryWorker', w.id, undefined, w);
      return w;
    });
  }

  /** A new monthly salary applies to months made from now on; months already entered keep their own amounts. */
  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Patch('workers/:id')
  editWorker(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = parse(workerSchema, body);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.worker(tx, a, id);
      await this.category(tx, a, p.categoryId);
      const after = await tx.salaryWorker.update({ where: { id }, data: p });
      await this.audit.record(tx, a, 'UPDATE', 'SalaryWorker', id, before, after);
      return after;
    });
  }

  /** No salary entered yet → deleted. Otherwise marked as left, so past salaries stay. */
  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Delete('workers/:id')
  removeWorker(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.worker(tx, a, id);
      if (await tx.salaryEntry.count({ where: { workerId: id } })) {
        const after = await tx.salaryWorker.update({ where: { id }, data: { active: false } });
        await this.audit.record(tx, a, 'UPDATE', 'SalaryWorker', id, before, after);
        return { result: 'hidden' as const };
      }
      await tx.salaryWorker.delete({ where: { id } });
      await this.audit.record(tx, a, 'DELETE', 'SalaryWorker', id, before, undefined);
      return { result: 'deleted' as const };
    });
  }

  /** Add or change one worker's salary for a month. */
  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Put('entries')
  save(@CurrentActor() a: Actor, @Body() body: unknown) {
    const { y, m } = parse(month, body);
    const p = parse(entrySchema, body);
    if (p.deduction > p.basic + p.allowance) throw new AppError('SALARY_NEGATIVE');
    return this.prisma.$transaction(async (tx) => {
      await this.worker(tx, a, p.workerId);
      const where = { workerId_bsYear_bsMonth: { workerId: p.workerId, bsYear: y, bsMonth: m } };
      const before = await tx.salaryEntry.findUnique({ where });
      const after = await tx.salaryEntry.upsert({ where, create: { ...p, orgId: a.orgId, bsYear: y, bsMonth: m }, update: p });
      await this.audit.record(tx, a, before ? 'UPDATE' : 'CREATE', 'SalaryEntry', after.id, before ?? undefined, after);
      return after;
    });
  }

  /** Enters the usual monthly salary for every active worker who has none in this month yet. */
  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Post('entries/fill')
  fill(@CurrentActor() a: Actor, @Body() body: unknown) {
    const { y, m } = parse(month, body);
    return this.prisma.$transaction(async (tx) => {
      const workers = await tx.salaryWorker.findMany({ where: { orgId: a.orgId, active: true } });
      const { count } = await tx.salaryEntry.createMany({ data: workers.map((w) => ({ orgId: a.orgId, workerId: w.id, bsYear: y, bsMonth: m, basic: w.monthly })), skipDuplicates: true });
      if (count) await this.audit.record(tx, a, 'CREATE', 'SalaryEntry', `${y}.${m}`, undefined, { y, m, count });
      return { count };
    });
  }

  /** Marks every unpaid salary of the month as paid on the given date. */
  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Post('entries/pay')
  pay(@CurrentActor() a: Actor, @Body() body: unknown) {
    const { y, m } = parse(month, body);
    const { paidOn } = parse(z.object({ paidOn: zBsDate }), body);
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.salaryEntry.findMany({ where: { orgId: a.orgId, bsYear: y, bsMonth: m, paidOn: '' }, select: { id: true } });
      const ids = rows.map((r) => r.id);
      await tx.salaryEntry.updateMany({ where: { id: { in: ids } }, data: { paidOn } });
      if (ids.length) await this.audit.record(tx, a, 'UPDATE', 'SalaryEntry', `${y}.${m}`, { ids, paidOn: '' }, { paidOn });
      return { count: ids.length };
    });
  }

  @Roles('SUPER_ADMIN', 'ACCOUNTANT')
  @Delete('entries/:id')
  removeEntry(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.salaryEntry.findFirst({ where: { id, orgId: a.orgId } });
      if (!before) throw NotFound();
      await tx.salaryEntry.delete({ where: { id } });
      await this.audit.record(tx, a, 'DELETE', 'SalaryEntry', id, before, undefined);
      return { ok: true };
    });
  }

  private async category(tx: Tx, a: Actor, id: string) {
    const c = await tx.salaryCategory.findFirst({ where: { id, orgId: a.orgId } });
    if (!c) throw NotFound();
    return c;
  }

  private async worker(tx: Tx, a: Actor, id: string) {
    const w = await tx.salaryWorker.findFirst({ where: { id, orgId: a.orgId } });
    if (!w) throw NotFound();
    return w;
  }

  private async assertFreeName(tx: Tx, a: Actor, name: string, except?: string) {
    if (await tx.salaryCategory.findFirst({ where: { orgId: a.orgId, name, ...(except ? { id: { not: except } } : {}) } })) throw Conflict('DUPLICATE');
  }
}
