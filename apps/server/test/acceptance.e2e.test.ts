/**
 * Acceptance tests from the client brief (section 12), run end-to-end over HTTP against a real
 * PostgreSQL database. Every expected figure below is the client's own figure.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/bootstrap';
import { seedOrganization } from '../src/seed/seed';

let app: INestApplication;
let prisma: PrismaClient;
const tok: Record<string, string> = {};
let fy: string;
let fund: string; // आन्तरिक चालु
let capitalFund: string;
let grantRecurrent: string;
const head: Record<string, string> = {};
const payee: Record<string, string> = {};

const http = () => request(app.getHttpServer());
const as = (who: string) => ({
  get: (u: string) => http().get(`/api${u}`).set('Authorization', `Bearer ${tok[who]}`),
  post: (u: string, b: object = {}) => http().post(`/api${u}`).set('Authorization', `Bearer ${tok[who]}`).send(b),
  patch: (u: string, b: object = {}) => http().patch(`/api${u}`).set('Authorization', `Bearer ${tok[who]}`).send(b),
  del: (u: string) => http().delete(`/api${u}`).set('Authorization', `Bearer ${tok[who]}`),
  put: (u: string, b: object = {}) => http().put(`/api${u}`).set('Authorization', `Bearer ${tok[who]}`).send(b),
});

async function login(username: string, password: string) {
  const r = await http().post('/api/auth/login').send({ username, password });
  expect(r.status).toBe(201);
  return r.body.token as string;
}

/** Accountant enters a Payment-mode voucher and finalises it (no separate approval step). Returns the approved voucher. */
async function pay(dateBs: string, headName: string, payeeKey: string, gross: string, vatIncluded: boolean, taxCode: string, extra: object = {}) {
  const c = await as('lekha').post(`/funds/${fund}/vouchers`, {
    dateBs,
    narration: `${headName} भुक्तानी`,
    mode: 'PAYMENT',
    payment: { expenseAccountId: head[headName], paymentMethod: 'EFT', payees: [{ payeeId: payee[payeeKey], gross, vatIncluded, taxCode, ...extra }] },
  });
  expect(c.status).toBe(201);
  const a = await as('lekha').post(`/vouchers/${c.body.id}/submit`);
  if (a.status !== 201) throw new Error(JSON.stringify(a.body));
  expect(a.body.status).toBe('APPROVED');
  return (await as('admin').get(`/vouchers/${c.body.id}`)).body;
}

async function bankBalance() {
  const r = await as('admin').get(`/reports/cash-book/${fund}?fy=${fy}`);
  expect(r.status).toBe(200);
  return r.body.closing.bank as string;
}

beforeAll(async () => {
  prisma = new PrismaClient();
  await seedOrganization(prisma, {
    users: [
      { username: 'admin', password: 'Admin12345', fullName: 'कार्यालय प्रमुख', post: 'प्रमुख', role: 'SUPER_ADMIN' },
      { username: 'lekha', password: 'Lekha12345', fullName: 'लेखापाल', post: 'लेखापाल', role: 'ACCOUNTANT' },
      { username: 'auditor', password: 'Audit12345', fullName: 'लेखापरीक्षक', post: 'लेखापरीक्षक', role: 'AUDITOR' },
    ],
  });
  app = await createApp();
  await app.init();
  tok.admin = await login('admin', 'Admin12345');
  tok.lekha = await login('lekha', 'Lekha12345');
  tok.auditor = await login('auditor', 'Audit12345');

  const meta = (await as('admin').get('/meta')).body;
  fy = meta.fiscalYears.find((f: { code: string }) => f.code === '2082/83').id;
  const f = (s: string, n: string) => meta.funds.find((x: { source: string; nature: string }) => x.source === s && x.nature === n).id;
  fund = f('INTERNAL', 'RECURRENT');
  capitalFund = f('INTERNAL', 'CAPITAL');
  grantRecurrent = f('GRANT', 'RECURRENT');

  const accounts = (await as('admin').get('/accounts')).body as { id: string; kind: string; nameNe: string }[];
  for (const a of accounts) head[a.kind === 'EXPENSE' ? a.nameNe : a.kind] = a.id;

  // Opening balance (मौज्दात जिम्मेवारी) at the start of FY 2082/83 — client figure.
  expect((await as('admin').post('/opening-balances', { fundId: fund, accountId: head.BANK, dateBs: '2082.04.01', amount: '50309038.73' })).status).toBe(201);

  // Appropriations (विनियोजन). The two statement heads use the client's figures; the rest are test budgets.
  const budgets: [string, string][] = [
    ['परामर्श सेवा', '1000000'],
    ['सेवा करार/ज्यालादारी शुल्क', '1800000'],
    ['कार्यालय संचालन', '3500000'],
    ['सूचना प्रविधि व्यवस्थापन', '600000'],
    ['पर्व मेला महोत्सव', '500000'],
    ['गुरुयोजना अध्ययन तथा पुनरावलोकन', '700000'],
    ['औषधी खरिद', '10000'],
  ];
  for (const [h, amt] of budgets) {
    const r = await as('admin').post('/budget-entries', { fiscalYearId: fy, fundId: fund, type: 'APPROPRIATION', accountId: head[h], amount: amt, note: 'आ.व. २०८२/८३ विनियोजन' });
    expect(r.status).toBe(201);
  }

  const mk = async (key: string, body: object) => {
    const r = await as('lekha').post('/payees', body);
    expect(r.status).toBe(201);
    payee[key] = r.body.id;
  };
  await mk('vatFirm', { name: 'हिमालय कन्सल्ट प्रा.लि.', pan: '601234567', vatRegistered: true, bankName: 'नेपाल बैंक', accountNo: '0100100200300', payeeType: 'FIRM' });
  await mk('firm', { name: 'ताप्लेजुङ सप्लायर्स', pan: '301234568', vatRegistered: false, bankName: 'राष्ट्रिय वाणिज्य बैंक', accountNo: '2200300400', payeeType: 'FIRM' });
  await mk('person', { name: 'राम बहादुर लिम्बु', pan: '112233445', vatRegistered: false, bankName: 'कृषि विकास बैंक', accountNo: '5500660077', payeeType: 'INDIVIDUAL' });

  // The office migrates mid-year: paper vouchers already reached 159.
  expect((await as('admin').post(`/funds/${fund}/voucher-start-number`, { fiscalYearId: fy, nextNumber: 160 })).status).toBe(201);
});

afterAll(async () => {
  await app?.close();
  await prisma?.$disconnect();
});

describe('Client acceptance figures (section 12)', () => {
  test('opening balance 5,03,09,038.73', async () => {
    const cb = (await as('admin').get(`/reports/cash-book/${fund}?fy=${fy}`)).body;
    expect(cb.opening.bank).toBe('50309038.73');
    expect(cb.opening.dateBs).toBe('2082.04.01');
  });

  test('V160 परामर्श सेवा VAT bill 79,100 → TDS 1,050, net 78,050, balance 5,02,30,988.73', async () => {
    const v = await pay('2082.04.05', 'परामर्श सेवा', 'vatFirm', '79100', true, 'VAT_SUPPLIER');
    expect(v.number).toBe(160);
    expect(v.payees[0].tds).toBe('1050.00');
    expect(v.payees[0].net).toBe('78050.00');
    expect(v.totals).toEqual({ debit: '79100.00', credit: '79100.00' });
    expect(v.wordsNe).toBe('रु. अठहत्तर हजार पचास मात्र'); // in words: the amount paid, after TDS
    expect(await bankBalance()).toBe('50230988.73');
  });

  test('V161 कर जम्मा 1,050 → balance 5,02,29,938.73, TDS pending 0', async () => {
    const pending = (await as('lekha').get(`/funds/${fund}/tds/pending?fy=${fy}`)).body;
    expect(pending).toHaveLength(1);
    expect(pending[0].tds).toBe('1050.00');
    const dep = await as('lekha').post(`/funds/${fund}/tax-deposit`, { dateBs: '2082.04.06', rowIds: [pending[0].id], eftRef: 'IRD-001' });
    expect(dep.status).toBe(201);
    expect(dep.body.totalAmount).toBe('1050.00');
    const a = await as('lekha').post(`/vouchers/${dep.body.id}/submit`);
    expect(a.status).toBe(201);
    expect(a.body.number).toBe(161);
    expect((await as('admin').get(`/vouchers/${dep.body.id}`)).body.wordsNe).toBe('रु. एक हजार पचास मात्र'); // a TDS deposit keeps its full amount
    expect(await bankBalance()).toBe('50229938.73');
    expect((await as('lekha').get(`/funds/${fund}/tds/pending?fy=${fy}`)).body).toHaveLength(0);
  });

  test('V162 VAT bill 4,52,465 → TDS 6,007 (round-up), net 4,46,458, balance 4,97,83,480.73', async () => {
    const v = await pay('2082.04.07', 'सूचना प्रविधि व्यवस्थापन', 'vatFirm', '452465', true, 'VAT_SUPPLIER');
    expect(v.number).toBe(162);
    expect(v.payees[0].tds).toBe('6007.00');
    expect(v.payees[0].net).toBe('446458.00');
    expect(await bankBalance()).toBe('49783480.73');
  });

  test.each([
    ['V170', 'कार्यालय संचालन', 'firm', '25305', false, 'NON_VAT_FIRM', '380.00', '24925.00'],
    ['V177', 'पर्व मेला महोत्सव', 'firm', '100000', false, 'NON_VAT_FIRM', '1500.00', '98500.00'],
    ['V179', 'गुरुयोजना अध्ययन तथा पुनरावलोकन', 'person', '500000', false, 'INDIVIDUAL_SERVICE', '75000.00', '425000.00'],
    ['V181', 'कार्यालय संचालन', 'firm', '15980', false, 'NON_VAT_FIRM', '240.00', '15740.00'],
    ['V183', 'परामर्श सेवा', 'person', '468000', false, 'INDIVIDUAL_SERVICE', '70200.00', '397800.00'],
  ])('%s %s %s → TDS and net', async (_v, h, p, gross, vat, code, tds, net) => {
    const before = BigInt((await bankBalance()).replace('.', ''));
    const v = await pay('2082.04.10', h as string, p as string, gross as string, vat as boolean, code as string);
    expect(v.payees[0].tds).toBe(tds);
    expect(v.payees[0].net).toBe(net);
    // bank falls by exactly the net paid; TDS stays in विविध until deposited
    expect(BigInt((await bankBalance()).replace('.', ''))).toBe(before - BigInt((net as string).replace('.', '')));
  });

  test('budget statement: बचत = विनियोजित − खर्च (सेवा करार 14,41,920; कार्यालय संचालन 31,80,137)', async () => {
    // Bring spending to the client's statement totals (3,58,080 and 3,19,863) with further vouchers.
    await pay('2082.04.15', 'सेवा करार/ज्यालादारी शुल्क', 'person', '200000', false, 'SALARY_SST');
    await pay('2082.04.15', 'सेवा करार/ज्यालादारी शुल्क', 'person', '158080', false, 'SALARY_SST');
    await pay('2082.04.15', 'कार्यालय संचालन', 'firm', '278578', false, 'NON_VAT_FIRM'); // 25,305 + 15,980 + 2,78,578 = 3,19,863
    const st = (await as('auditor').get(`/reports/budget-statement/${fund}?fy=${fy}`)).body;
    const row = (n: string) => st.rows.find((r: { nameNe: string }) => r.nameNe === n);
    expect(row('सेवा करार/ज्यालादारी शुल्क')).toMatchObject({ allocated: '1800000.00', spent: '358080.00', saving: '1441920.00' });
    expect(row('कार्यालय संचालन')).toMatchObject({ allocated: '3500000.00', spent: '319863.00', saving: '3180137.00' });
    const sum = (k: string) => st.rows.reduce((s: bigint, r: Record<string, string>) => s + BigInt(r[k].replace('.', '')), 0n);
    expect(BigInt(st.totals.allocated.replace('.', ''))).toBe(sum('allocated'));
    expect(BigInt(st.totals.saving.replace('.', ''))).toBe(sum('allocated') - sum('spent'));
  });

  test('trend chart totals agree exactly with the budget statement and cash book', async () => {
    const P = (s: string) => BigInt(s.replace('.', ''));
    const tr = (await as('auditor').get(`/reports/trend?fy=${fy}&fund=${fund}`)).body;
    const st = (await as('auditor').get(`/reports/budget-statement/${fund}?fy=${fy}`)).body;
    const cb = (await as('auditor').get(`/reports/cash-book/${fund}?fy=${fy}`)).body;
    const sum = (k: string) => tr.days.reduce((s: bigint, d: Record<string, string>) => s + P(d[k]), 0n);
    expect(sum('expense')).toBe(P(st.totals.spent));
    expect(sum('paid')).toBe(P(cb.totals.bankCr) - P(cb.totals.bankDr));
    expect(sum('tds')).toBe(P(cb.totals.miscCr));
    expect(tr.allocated).toBe(st.totals.allocated);
  });

  test('cash book reconciles to the paisa: opening + receipts − payments = closing, every row', async () => {
    const cb = (await as('auditor').get(`/reports/cash-book/${fund}?fy=${fy}`)).body;
    const P = (s: string) => BigInt(s.replace('.', ''));
    let bal = P(cb.opening.bank);
    let n = 0;
    for (const m of cb.months)
      for (const r of m.rows) {
        bal += P(r.bankDr) - P(r.bankCr);
        expect(P(r.bankBalance)).toBe(bal);
        // every voucher: budget expense = bank paid + TDS withheld − TDS deposited
        expect(P(r.budgetExpense) + P(r.miscDr)).toBe(P(r.bankCr) - P(r.bankDr) + P(r.miscCr));
        n++;
      }
    expect(n).toBe(11);
    expect(P(cb.closing.bank)).toBe(bal);
    expect(cb.months[0].rows[0].number).toBe(160);
    // numbering is gap-free from 160
    const numbers = cb.months.flatMap((m: { rows: { number: number }[] }) => m.rows.map((r) => r.number));
    expect(numbers).toEqual(numbers.map((_: number, i: number) => 160 + i));
  });
});

describe('No-mistake rules (section 8)', () => {
  const base = (over: object = {}) => ({ dateBs: '2082.04.20', narration: 'test', mode: 'MANUAL', ...over });

  test('Dr ≠ Cr is blocked', async () => {
    const r = await as('lekha').post(`/funds/${fund}/vouchers`, base({ lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '1000' }, { side: 'CR', accountId: head.BANK, amount: '999.99' }] }));
    expect(r.status).toBe(400);
    expect(r.body.issues.map((i: { code: string }) => i.code)).toContain('VOUCHER_UNBALANCED');
  });

  test('overspending a head is blocked at submit; Super Admin may override with a reason', async () => {
    const c = await as('lekha').post(`/funds/${fund}/vouchers`, base({ lines: [{ side: 'DR', accountId: head['औषधी खरिद'], amount: '10000.01' }, { side: 'CR', accountId: head.BANK, amount: '10000.01' }] }));
    expect(c.status).toBe(201);
    const s = await as('lekha').post(`/vouchers/${c.body.id}/submit`);
    expect(s.status).toBe(400);
    expect(s.body.code).toBe('BUDGET_EXCEEDED');
    expect((await as('admin').post(`/vouchers/${c.body.id}/submit`, { budgetOverrideReason: 'x' })).body.code).toBe('BUDGET_EXCEEDED');
    // An accountant's reason is ignored: only the Super Admin may exceed a budget.
    expect((await as('lekha').post(`/vouchers/${c.body.id}/submit`, { budgetOverrideReason: 'मन्त्रालयको स्वीकृति अनुसार' })).body.code).toBe('BUDGET_EXCEEDED');
    await as('admin').post(`/vouchers/${c.body.id}/cancel`, { reason: 'test cleanup' }).expect(201);
  });

  test('paying more than the bank balance is refused until the user confirms it', async () => {
    await as('admin').post('/budget-entries', { fiscalYearId: fy, fundId: grantRecurrent, type: 'APPROPRIATION', accountId: head['कार्यालय संचालन'], amount: '99999999999', note: 'test' }).expect(201);
    // grant fund shares the same bank account; the shared balance is ~4.8 crore
    const c = await as('admin').post(`/funds/${grantRecurrent}/vouchers`, base({ lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '60000000' }, { side: 'CR', accountId: head.BANK, amount: '60000000' }] }));
    const a = await as('admin').post(`/vouchers/${c.body.id}/submit`);
    expect(a.status).toBe(400);
    expect(a.body.code).toBe('INSUFFICIENT_BALANCE');
    await as('admin').post(`/vouchers/${c.body.id}/cancel`, { reason: 'test cleanup' }).expect(201);
  });

  test('capital head in a चालु fund (and recurrent head in a पूँजीगत fund) is blocked', async () => {
    const r1 = await as('lekha').post(`/funds/${fund}/vouchers`, base({ lines: [{ side: 'DR', accountId: head['फर्निचर मेसिनरी औजार खरिद'], amount: '100' }, { side: 'CR', accountId: head.BANK, amount: '100' }] }));
    expect(r1.body.issues.map((i: { code: string }) => i.code)).toContain('HEAD_NATURE_MISMATCH');
    const r2 = await as('lekha').post(`/funds/${capitalFund}/vouchers`, base({ lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '100' }, { side: 'CR', accountId: head.BANK, amount: '100' }] }));
    expect(r2.body.issues.map((i: { code: string }) => i.code)).toContain('HEAD_NATURE_MISMATCH');
  });

  test('dates outside the fiscal year and invalid BS dates are blocked', async () => {
    const lines = [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '100' }, { side: 'CR', accountId: head.BANK, amount: '100' }];
    expect((await as('lekha').post(`/funds/${fund}/vouchers`, base({ dateBs: '2082.03.32', lines }))).body.code).toBe('DATE_OUTSIDE_FISCAL_YEAR');
    expect((await as('lekha').post(`/funds/${fund}/vouchers`, base({ dateBs: '2082.08.30', lines }))).body.code).toBe('VALIDATION'); // Mangsir 2082 has 29 days
  });

  test('locked month blocks entry until Super Admin unlocks', async () => {
    const lines = [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '100' }, { side: 'CR', accountId: head.BANK, amount: '100' }];
    await as('admin').post(`/fiscal-years/${fy}/locks`, { bsYear: 2082, bsMonth: 5, locked: true }).expect(201);
    expect((await as('lekha').post(`/funds/${fund}/vouchers`, base({ dateBs: '2082.05.02', lines }))).body.code).toBe('PERIOD_LOCKED');
    await as('admin').post(`/fiscal-years/${fy}/locks`, { bsYear: 2082, bsMonth: 5, locked: false }).expect(201);
    const ok = await as('lekha').post(`/funds/${fund}/vouchers`, base({ dateBs: '2082.05.02', lines }));
    expect(ok.status).toBe(201);
    await as('lekha').post(`/vouchers/${ok.body.id}/cancel`, { reason: 'test cleanup' }).expect(201);
  });

  test('duplicate bill warns and needs explicit confirmation', async () => {
    const body = { dateBs: '2082.04.20', narration: 'बिल', mode: 'PAYMENT', payment: { expenseAccountId: head['कार्यालय संचालन'], payees: [{ payeeId: payee.firm, gross: '1000', vatIncluded: false, taxCode: 'NON_VAT_FIRM', billNo: 'B-77' }] } };
    const first = await as('lekha').post(`/funds/${fund}/vouchers`, body);
    expect(first.status).toBe(201);
    const dup = await as('lekha').post(`/funds/${fund}/vouchers`, body);
    expect(dup.status).toBe(409);
    expect(dup.body.issues.map((i: { code: string }) => i.code)).toContain('DUPLICATE_BILL');
    const confirmed = await as('lekha').post(`/funds/${fund}/vouchers`, { ...body, confirmDuplicate: true });
    expect(confirmed.status).toBe(201);
    for (const id of [first.body.id, confirmed.body.id]) await as('lekha').post(`/vouchers/${id}/cancel`, { reason: 'test cleanup' }).expect(201);
  });

  test('VAT can only be ticked for VAT-registered payees; TDS override needs a reason; exempt needs a reason', async () => {
    const mk = (p: object) => as('lekha').post(`/funds/${fund}/vouchers`, { dateBs: '2082.04.20', narration: 'x', mode: 'PAYMENT', payment: { expenseAccountId: head['कार्यालय संचालन'], payees: [{ payeeId: payee.firm, gross: '1000', vatIncluded: false, taxCode: 'NON_VAT_FIRM', ...p }] } });
    // "Includes VAT" is the user's choice for any payee: TDS is then worked out on the amount before VAT.
    const vat = await mk({ gross: '1130', vatIncluded: true });
    expect(vat.status).toBe(201);
    expect(vat.body.payees[0].tds).toBe('15.00');
    await as('lekha').post(`/vouchers/${vat.body.id}/cancel`, { reason: 'cleanup' }).expect(201);
    expect((await mk({ tdsOverride: '10' })).body.issues.map((i: { code: string }) => i.code)).toContain('TDS_OVERRIDE_REASON');
    expect((await mk({ taxCode: 'EXEMPT' })).body.issues.map((i: { code: string }) => i.code)).toContain('TDS_EXEMPT_REASON');
    const ok = await mk({ tdsOverride: '10', tdsOverrideReason: 'कर कार्यालयको पत्र अनुसार' });
    expect(ok.status).toBe(201);
    expect(ok.body.payees[0].tds).toBe('10.00');
    await as('lekha').post(`/vouchers/${ok.body.id}/cancel`, { reason: 'test cleanup' }).expect(201);
  });

  test('PAN must be 9 digits', async () => {
    const r = await as('lekha').post('/payees', { name: 'गलत PAN', pan: '12345' });
    expect(r.status).toBe(400);
  });

  test('a voucher may be dated before vouchers already posted; the cash book still lists by date', async () => {
    const lines = [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '100' }, { side: 'CR', accountId: head.BANK, amount: '100' }];
    const c = await as('lekha').post(`/funds/${fund}/vouchers`, base({ dateBs: '2082.04.08', lines }));
    const a = await as('lekha').post(`/vouchers/${c.body.id}/submit`);
    expect(a.status).toBe(201);
    const months = (await as('admin').get(`/reports/cash-book/${fund}?fy=${fy}`)).body.months as { rows: { number: number; dateBs: string }[] }[];
    const rows = months.flatMap((m) => m.rows);
    const dates = rows.map((r) => r.dateBs);
    expect(dates).toEqual([...dates].sort());
    const at = rows.findIndex((r) => r.number === a.body.number);
    expect(rows.slice(at + 1).some((r) => r.number < a.body.number)).toBe(true); // a lower number with a later date
  });
});

describe('Roles & audit trail (section 3)', () => {
  test('auditor is read-only everywhere', async () => {
    expect((await as('auditor').get(`/reports/cash-book/${fund}?fy=${fy}`)).status).toBe(200);
    expect((await as('auditor').get('/audit')).status).toBe(200);
    const writes = [
      as('auditor').post(`/funds/${fund}/vouchers`, {}),
      as('auditor').post('/payees', { name: 'x' }),
      as('auditor').post('/budget-entries', {}),
      as('auditor').post('/users', {}),
      as('auditor').put(`/vouchers/00000000-0000-4000-8000-000000000000`, {}),
    ];
    for (const r of await Promise.all(writes)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('AUDITOR_READ_ONLY');
    }
  });

  test("accountant cannot finalise someone else's voucher, change budgets, tax rates or users", async () => {
    const c = await as('admin').post(`/funds/${fund}/vouchers`, { dateBs: '2082.04.20', narration: 'x', mode: 'MANUAL', lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '1' }, { side: 'CR', accountId: head.BANK, amount: '1' }] });
    expect((await as('lekha').post(`/vouchers/${c.body.id}/submit`)).status).toBe(403);
    expect((await as('lekha').post(`/vouchers/${c.body.id}/approve`)).status).toBe(403);
    expect((await as('lekha').post('/budget-entries', {})).status).toBe(403);
    expect((await as('lekha').post('/tax-rules', {})).status).toBe(403);
    expect((await as('lekha').get('/users')).status).toBe(403);
    await as('admin').post(`/vouchers/${c.body.id}/cancel`, { reason: 'cleanup' }).expect(201);
  });

  test('a bank and branch typed on a payee are offered from then on, once each', async () => {
    const bank = { bankName: 'परीक्षण सहकारी', bankBranch: 'फुङलिङ' };
    await as('lekha').post('/payees', { name: 'बैंक परीक्षण १', ...bank }).expect(201);
    await as('lekha').post('/payees', { name: 'बैंक परीक्षण २', ...bank }).expect(201);
    const list = (await as('lekha').get('/banks')).body as { bankName: string; bankBranch: string }[];
    expect(list.filter((b) => b.bankName === bank.bankName)).toEqual([bank]);
  });

  test('approved vouchers cannot be edited or cancelled', async () => {
    const list = (await as('admin').get(`/funds/${fund}/vouchers?fy=${fy}&status=APPROVED`)).body.items;
    const id = list[0].id;
    expect((await as('admin').put(`/vouchers/${id}`, { dateBs: '2082.04.20', narration: 'x', mode: 'MANUAL', lines: [] })).status).toBe(409);
    expect((await as('admin').post(`/vouchers/${id}/cancel`, { reason: 'x' })).body.code).toBe('VOUCHER_NOT_CANCELLABLE');
  });

  test('5 wrong passwords lock the account', async () => {
    await as('admin').post('/users', { username: 'temp', password: 'Temp12345', fullName: 'Temp', post: '', role: 'ACCOUNTANT' }).expect(201);
    for (let i = 0; i < 5; i++) await http().post('/api/auth/login').send({ username: 'temp', password: 'wrong' }).expect(401);
    const r = await http().post('/api/auth/login').send({ username: 'temp', password: 'Temp12345' });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('LOGIN_LOCKED');
  });

  test('audit log is append-only at the database level and its hash chain is intact', async () => {
    await expect(prisma.auditLog.deleteMany({})).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.updateMany({ data: { action: 'X' } })).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRawUnsafe('TRUNCATE "AuditLog"')).rejects.toThrow(/append-only/);
    const v = (await as('auditor').get('/audit/verify')).body;
    expect(v).toEqual({ intact: true, firstBrokenId: null });
    const log = (await as('auditor').get('/audit?entity=Voucher&pageSize=200')).body.items.map((x: { action: string }) => x.action);
    expect(log).toEqual(expect.arrayContaining(['CREATE', 'APPROVE', 'CANCEL']));
  });

  test('budget sub-heads: only Super Admin adds/edits; duplicates refused; used number is frozen', async () => {
    const c = await as('admin').post('/sub-heads', { code: '3510013', nameNe: 'पाथीभरा क्षेत्र विकास समिति' });
    expect(c.status).toBe(201);
    expect(c.body.nameEn).toBe('पाथीभरा क्षेत्र विकास समिति'); // English name optional
    expect((await as('admin').post('/sub-heads', { code: '3510013', nameNe: 'दोहोरो' })).body.code).toBe('SUBHEAD_CODE_EXISTS');
    expect((await as('lekha').post('/sub-heads', { code: '3510014', nameNe: 'x' })).status).toBe(403);
    expect((await as('auditor').post('/sub-heads', { code: '3510014', nameNe: 'x' })).status).toBe(403);
    const v = await as('lekha').post(`/funds/${fund}/vouchers`, { dateBs: '2082.04.20', narration: 'x', mode: 'MANUAL', budgetSubHeadId: c.body.id, lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '1' }, { side: 'CR', accountId: head.BANK, amount: '1' }] });
    expect(v.status).toBe(201);
    expect((await as('admin').put(`/sub-heads/${c.body.id}`, {})).status).toBe(404); // PATCH only
    const ch = await http().patch(`/api/sub-heads/${c.body.id}`).set('Authorization', `Bearer ${tok.admin}`).send({ code: '9999999' });
    expect(ch.body.code).toBe('SUBHEAD_IN_USE');
    const nm = await http().patch(`/api/sub-heads/${c.body.id}`).set('Authorization', `Bearer ${tok.admin}`).send({ nameNe: 'पाथीभरा क्षेत्र विकास समिति (सच्याइएको)' });
    expect(nm.status).toBe(200);
    await as('lekha').post(`/vouchers/${v.body.id}/cancel`, { reason: 'cleanup' }).expect(201);
  });
});

describe('आम्दानी (income)', () => {
  test('income voucher: Dr bank / Cr income head of its own source; raises the shared bank balance once approved', async () => {
    const heads = (await as('admin').get('/accounts?kind=REVENUE')).body as { id: string; nameNe: string; source: string }[];
    const ticket = heads.find((h) => h.nameNe === 'प्रवेश/टिकट शुल्क')!;
    const federal = heads.find((h) => h.nameNe === 'संघीय सरकार अनुदान')!;
    expect(ticket.source).toBe('INTERNAL');
    expect(federal.source).toBe('GRANT');
    const receipt = (accountId: string, amount = '12500.50') => ({ dateBs: '2083.03.25', narration: 'टिकट बिक्री', mode: 'RECEIPT', receipt: { revenueAccountId: accountId, depositTo: 'BANK', amount, receivedFrom: 'टिकट काउन्टर', receiptNo: 'R-101' } });

    // A grant income head cannot be received into an आन्तरिक fund, and vice versa.
    expect((await as('lekha').post(`/funds/${fund}/vouchers`, receipt(federal.id))).body.code).toBe('INCOME_SOURCE_MISMATCH');
    expect((await as('lekha').post(`/funds/${grantRecurrent}/vouchers`, receipt(ticket.id))).body.code).toBe('INCOME_SOURCE_MISMATCH');

    const before = (await as('admin').get(`/reports/income/INTERNAL?fy=${fy}`)).body;
    const bankBefore = await bankBalance();
    const c = await as('lekha').post(`/funds/${fund}/vouchers`, receipt(ticket.id));
    expect(c.status).toBe(201);
    expect(c.body.lines.map((l: { side: string; accountKind: string; amount: string }) => [l.side, l.accountKind, l.amount])).toEqual([['DR', 'BANK', '12500.50'], ['CR', 'REVENUE', '12500.50']]);
    const pending = (await as('admin').get(`/reports/income/INTERNAL?fy=${fy}`)).body;
    expect(pending.heads.find((h: { id: string }) => h.id === ticket.id).pending).toBe('12500.50'); // draft
    const a = await as('lekha').post(`/vouchers/${c.body.id}/submit`); // finalises at once
    expect(a.status).toBe(201);
    expect(a.body.number).toBeGreaterThan(0);

    const after = (await as('admin').get(`/reports/income/INTERNAL?fy=${fy}`)).body;
    expect(after.heads.find((h: { id: string }) => h.id === ticket.id).received).toBe('12500.50');
    expect(BigInt(after.totals.received.replace('.', '')) - BigInt(before.totals.received.replace('.', ''))).toBe(1250050n);
    expect(after.vouchers[0]).toMatchObject({ receivedFrom: 'टिकट काउन्टर', receiptNo: 'R-101', status: 'APPROVED' });
    expect(BigInt((await bankBalance()).replace('.', '')) - BigInt(bankBefore.replace('.', ''))).toBe(1250050n);
    const sm = (await as('admin').get(`/reports/fund-summaries?fy=${fy}`)).body.find((s: { fund: { id: string } }) => s.fund.id === fund);
    expect(sm.income).toBe('12500.50');
    // Income is not budget expense.
    const st = (await as('admin').get(`/reports/budget-statement/${fund}?fy=${fy}`)).body;
    expect(st.rows.some((r: { accountId: string }) => r.accountId === ticket.id)).toBe(false);
  });

  test('accountant cannot add income heads; Super Admin must give the source', async () => {
    expect((await as('lekha').post('/accounts', { kind: 'REVENUE', code: '14999', nameNe: 'x', nameEn: 'x', source: 'INTERNAL' })).status).toBe(403);
    expect((await as('admin').post('/accounts', { kind: 'REVENUE', code: '14999', nameNe: 'x', nameEn: 'x' })).body.code).toBe('INCOME_SOURCE_REQUIRED');
    const ok = await as('admin').post('/accounts', { kind: 'REVENUE', code: '14999', nameNe: 'नयाँ आम्दानी', nameEn: 'New income', source: 'INTERNAL' });
    expect(ok.status).toBe(201);
    expect(ok.body.source).toBe('INTERNAL');
  });
});

/** The office's own cash book, vouchers 4 कार्यालय संचालन (36,090) and 5 कर जम्मा (542). */
test('कर जम्मा with the payment: two vouchers in a row, shown in the cash book as on paper', async () => {
  const draft = async (dateBs = '2083.03.15') =>
    (await as('lekha').post(`/funds/${fund}/vouchers`, { dateBs, narration: 'कार्यालय संचालन', mode: 'PAYMENT', confirmDuplicate: true, payment: { expenseAccountId: head['कार्यालय संचालन'], payees: [{ payeeId: payee.firm, gross: '36090', vatIncluded: false, taxCode: 'NON_VAT_FIRM' }] } })).body;
  const before = await bankBalance();
  const pendingBefore = (await as('lekha').get(`/funds/${fund}/tds/pending?fy=${fy}`)).body.length;
  const v = await draft();

  // Refused deposits leave the payment unposted too.
  const early = await as('lekha').post(`/vouchers/${v.id}/approve`, { taxDeposit: { dateBs: '2083.03.14', eftRef: '' } });
  expect(early.body.code).toBe('TAX_DEPOSIT_BEFORE_PAYMENT');
  expect((await as('lekha').get(`/vouchers/${v.id}`)).body).toMatchObject({ status: 'DRAFT', number: null });
  expect(await bankBalance()).toBe(before);

  const a = await as('lekha').post(`/vouchers/${v.id}/approve`, { taxDeposit: { dateBs: '2083.03.15', eftRef: 'IRD-5' } });
  expect(a.status).toBe(201);
  expect(a.body.taxDeposit.number).toBe(a.body.number + 1);

  const book = (await as('admin').get(`/reports/cash-book/${fund}?fy=${fy}`)).body.months.flatMap((m: { rows: unknown[] }) => m.rows) as Record<string, string | number>[];
  const at = book.findIndex((r) => r.number === a.body.number);
  expect(book[at]).toMatchObject({ bankCr: '35548.00', budgetExpense: '36090.00', miscDr: '0.00', miscCr: '542.00' });
  // Every row names its head: the expense head on the payment, the TDS account on the deposit.
  const names = (r: unknown) => (r as { heads: { nameNe: string }[] }).heads.map((h) => h.nameNe);
  expect(names(book[at])).toEqual(['कार्यालय संचालन']);
  expect(names(book[at + 1])).toEqual(['अग्रिम कर कट्टी दायित्व']);
  const listed = (await as('lekha').get(`/funds/${fund}/vouchers?fy=${fy}`)).body.items as { id: string }[];
  expect(names(listed.find((x) => x.id === v.id))).toEqual(['कार्यालय संचालन']);
  expect(book[at + 1]).toMatchObject({ number: a.body.number + 1, bankCr: '542.00', budgetExpense: '0.00', miscDr: '542.00', miscCr: '0.00' });

  // The account list shows the same money as the books.
  const bal = (await as('lekha').get(`/funds/${fund}/account-balances?fy=${fy}`)).body as { id: string; balance: string }[];
  expect(bal.find((x) => x.id === head.BANK)!.balance).toBe(await bankBalance());

  const cents = (x: string) => BigInt(x.replace('.', ''));
  expect(cents(before) - cents(await bankBalance())).toBe(3609000n); // net + tax = the whole bill
  expect((await as('lekha').get(`/funds/${fund}/tds/pending?fy=${fy}`)).body).toHaveLength(pendingBefore); // nothing left to deposit
  expect((await as('admin').get(`/reports/trial-balance?fy=${fy}`)).body.balanced).toBe(true);
  const again = await as('lekha').post(`/funds/${fund}/tax-deposit`, { dateBs: '2083.03.16', rowIds: [a.body.payees[0].id] });
  expect(again.body.code).toBe('TAX_DEPOSIT_ROWS_UNAVAILABLE'); // never twice

  // No TDS on the voucher: there is nothing to deposit.
  const m = (await as('lekha').post(`/funds/${fund}/vouchers`, { dateBs: '2083.03.15', narration: 'x', mode: 'MANUAL', lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '1' }, { side: 'CR', accountId: head.BANK, amount: '1' }] })).body;
  expect((await as('lekha').post(`/vouchers/${m.id}/approve`, { taxDeposit: { dateBs: '2083.03.15', eftRef: '' } })).body.code).toBe('TAX_DEPOSIT_EMPTY');
  await as('lekha').post(`/vouchers/${m.id}/cancel`, { reason: 'cleanup' }).expect(201);
});

test('removing a payee: never used is deleted, used is hidden, and the same PAN brings it back', async () => {
  const list = async (q = '') => (await as('lekha').get(`/payees${q}`)).body as { id: string; active: boolean }[];
  const spare = (await as('lekha').post('/payees', { name: 'test payee', pan: '123456789' })).body.id;
  expect((await as('auditor').del(`/payees/${spare}`)).status).toBe(403);
  expect((await as('lekha').del(`/payees/${spare}`)).body.result).toBe('deleted');
  expect((await list('?all=true')).some((p) => p.id === spare)).toBe(false);

  const rows = await prisma.voucherPayee.count({ where: { payeeId: payee.firm } });
  expect(rows).toBeGreaterThan(0);
  expect((await as('lekha').del(`/payees/${payee.firm}`)).body.result).toBe('hidden');
  expect((await list()).some((p) => p.id === payee.firm)).toBe(false);
  expect((await list('?all=true')).find((p) => p.id === payee.firm)?.active).toBe(false);
  expect(await prisma.voucherPayee.count({ where: { payeeId: payee.firm } })).toBe(rows);

  const back = await as('lekha').post('/payees', { name: 'ताप्लेजुङ सप्लायर्स', pan: '301234568', bankName: 'राष्ट्रिय वाणिज्य बैंक', accountNo: '2200300400' });
  expect(back.body).toMatchObject({ id: payee.firm, active: true });
  expect((await as('lekha').post('/payees', { name: 'x', pan: '301234568' })).body.code).toBe('PAYEE_PAN_EXISTS');
});

test('start afresh: vouchers go to the recycle bin, budgets stay, and a restore puts everything back', async () => {
  const books = async () => {
    const all = [];
    for (const f of [fund, capitalFund, grantRecurrent]) for (const u of [`/reports/cash-book/${f}?fy=${fy}`, `/funds/${f}/account-balances?fy=${fy}`]) all.push((await as('admin').get(u)).body);
    return JSON.stringify(all);
  };
  const rows = async () => JSON.stringify(await Promise.all([prisma.voucher.findMany({ orderBy: { id: 'asc' } }), prisma.voucherLine.findMany({ orderBy: { id: 'asc' } }), prisma.voucherPayee.findMany({ orderBy: { id: 'asc' } }), prisma.voucherCounter.findMany({ orderBy: [{ fundId: 'asc' }, { fiscalYearId: 'asc' }] })]));
  const kept = async () => JSON.stringify(await Promise.all([prisma.budgetEntry.findMany({ orderBy: { id: 'asc' } }), prisma.openingBalance.findMany({ orderBy: { id: 'asc' } }), prisma.ledgerAccount.findMany({ orderBy: { id: 'asc' } })]));
  const [b0, r0, k0, n] = [await books(), await rows(), await kept(), await prisma.voucher.count()];

  expect((await as('lekha').post('/recycle-bin', { password: 'Lekha12345' })).status).toBe(403);
  expect((await as('auditor').get('/recycle-bin')).status).toBe(403);
  expect((await as('admin').post('/recycle-bin', { password: 'wrong' })).body.code).toBe('PASSWORD_CURRENT_WRONG');
  expect(await prisma.voucher.count()).toBe(n);

  const c = await as('admin').post('/recycle-bin', { password: 'Admin12345' });
  expect(c.body.count).toBe(n);
  expect(await prisma.voucher.count()).toBe(0);
  expect(await kept()).toBe(k0);
  expect(await bankBalance()).toBe('50309038.73'); // only the opening balance is left
  expect((await as('admin').post('/recycle-bin', { password: 'Admin12345' })).body.code).toBe('BIN_NOTHING_TO_CLEAR');
  expect((await as('admin').get(`/recycle-bin/${c.body.id}`)).body).toHaveLength(n);
  // A payee used only by binned vouchers is kept for them.
  expect((await as('admin').del(`/payees/${payee.person}`)).body.result).toBe('hidden');

  // Numbering starts again; the new no. 1 blocks a restore until it is binned too.
  const draft = { dateBs: '2083.03.30', narration: 'x', mode: 'MANUAL', lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount: '1' }, { side: 'CR', accountId: head.BANK, amount: '1' }] };
  const v = (await as('lekha').post(`/funds/${fund}/vouchers`, draft)).body;
  expect((await as('lekha').post(`/vouchers/${v.id}/approve`)).body.number).toBe(1);
  expect((await as('admin').post(`/recycle-bin/${c.body.id}/restore`)).body.code).toBe('BIN_NUMBERS_TAKEN');
  expect((await as('admin').post('/recycle-bin', { password: 'Admin12345' })).body.count).toBe(1);

  expect((await as('admin').post(`/recycle-bin/${c.body.id}/restore`)).body.count).toBe(n);
  expect(await rows()).toBe(r0);
  expect(await books()).toBe(b0);
  expect((await as('admin').get('/recycle-bin')).body.batches).toHaveLength(1);
  expect((await as('admin').get('/audit/verify')).body.intact).toBe(true);
});

test('recycle bin: chosen vouchers come back with the next free numbers, a payment always with its tax deposit', async () => {
  const before = await prisma.voucher.findMany({ include: { payees: true, lines: true } });
  const bin = (await as('admin').post('/recycle-bin', { password: 'Admin12345' })).body.id;
  const left = before.length;
  const deposit = before.find((v) => v.mode === 'TAX_DEPOSIT' && v.status === 'APPROVED' && v.narration.startsWith('कर जम्मा (गो.भौ.नं.'))!;
  const paid = before.filter((v) => v.payees.some((p) => p.depositVoucherId === deposit.id));
  expect(paid).toHaveLength(1);
  const income = before.find((v) => v.mode === 'RECEIPT' && v.status === 'APPROVED' && v.id !== paid[0].id)!;

  expect((await as('lekha').post(`/recycle-bin/${bin}/restore`, { ids: [income.id] })).status).toBe(403);
  // Only the payment is chosen: its deposit comes along, numbered 1 and 2, and names the new number.
  const r = await as('admin').post(`/recycle-bin/${bin}/restore`, { ids: [paid[0].id] });
  expect(r.body).toEqual({ count: 2, left: left - 2 });
  const now = async (id: string) => prisma.voucher.findUniqueOrThrow({ where: { id }, include: { lines: true, payees: true } });
  expect(await now(paid[0].id)).toMatchObject({ number: 1, totalAmount: paid[0].totalAmount, dateBs: paid[0].dateBs, status: 'APPROVED' });
  expect(await now(deposit.id)).toMatchObject({ number: 2, narration: 'कर जम्मा (गो.भौ.नं. १ को कर कट्टी)' });
  expect((await now(paid[0].id)).payees[0].depositVoucherId).toBe(deposit.id);
  expect((await now(paid[0].id)).lines).toHaveLength(paid[0].lines.length);
  expect(await prisma.voucher.count()).toBe(2);
  expect((await as('admin').post(`/recycle-bin/${bin}/restore`, { ids: [paid[0].id] })).status).toBe(409); // not twice

  expect((await as('admin').post(`/recycle-bin/${bin}/restore`, { ids: [income.id] })).body.count).toBe(1);
  // The rest: nothing lost, and every fund's numbers run without a gap.
  expect((await as('admin').post(`/recycle-bin/${bin}/restore`)).body).toEqual({ count: left - 3, left: 0 });
  const after = await prisma.voucher.findMany({ include: { payees: true, lines: true } });
  expect(after.map((v) => v.id).sort()).toEqual(before.map((v) => v.id).sort());
  const total = (vs: typeof after) => vs.flatMap((v) => v.lines).reduce((s, l) => s + l.amount, 0n);
  expect(total(after)).toBe(total(before));
  const series = new Map<string, number[]>();
  for (const v of after) if (v.number !== null) series.set(v.fundId + v.fiscalYearId, [...(series.get(v.fundId + v.fiscalYearId) ?? []), v.number]);
  for (const s of series.values()) expect(s.sort((x, y) => x - y)).toEqual(s.map((_, i) => i + 1));
  for (const c of await prisma.voucherCounter.findMany()) expect(c.nextNumber).toBe((series.get(c.fundId + c.fiscalYearId)?.length ?? 0) + 1);
  expect((await as('admin').get(`/reports/trial-balance?fy=${fy}`)).body.balanced).toBe(true);
  expect((await as('admin').get('/audit/verify')).body.intact).toBe(true);
});

test('numbers can be put in date order: same numbers, no gap, tax deposits name the new number', async () => {
  const url = `/funds/${fund}/renumber`;
  const make = async (dateBs: string) => {
    const v = (await as('lekha').post(`/funds/${fund}/vouchers`, { dateBs, narration: 'renumber', mode: 'PAYMENT', confirmDuplicate: true, payment: { expenseAccountId: head['कार्यालय संचालन'], payees: [{ payeeId: payee.firm, gross: '1000', vatIncluded: false, taxCode: 'NON_VAT_FIRM' }] } })).body;
    return (await as('lekha').post(`/vouchers/${v.id}/approve`, { taxDeposit: { dateBs, eftRef: '' } })).body;
  };
  await make('2083.03.20');
  const early = await make('2082.04.02'); // entered last, dated first
  const all = () => prisma.voucher.findMany({ where: { fundId: fund, fiscalYearId: fy, number: { not: null } }, orderBy: [{ dateAd: 'asc' }, { number: 'asc' }] });
  const before = await all();
  const book = async () => (await as('admin').get(`/reports/cash-book/${fund}?fy=${fy}`)).body;
  const closing = (await book()).closing;

  expect((await as('lekha').get(`${url}?fy=${fy}`)).status).toBe(403);
  const plan = (await as('admin').get(`${url}?fy=${fy}`)).body as { id: string; from: number; to: number }[];
  const changes = plan.filter((r) => r.from !== r.to).map(({ id, to }) => ({ id, to }));
  expect(changes.length).toBeGreaterThan(0);
  expect((await as('admin').post(url, { fiscalYearId: fy, changes: changes.slice(1) })).body.code).toBe('VOUCHER_STALE');
  expect((await all()).map((v) => v.number)).toEqual(before.map((v) => v.number));

  expect((await as('admin').post(url, { fiscalYearId: fy, changes })).body.count).toBe(changes.length);
  const after = await all();
  expect(after.map((v) => v.id)).toEqual(before.map((v) => v.id)); // same-day order kept
  expect(after.map((v) => v.number)).toEqual(before.map((v) => v.number!).sort((x, y) => x - y));
  const [p, d] = [after.find((v) => v.id === early.id)!, after.find((v) => v.id === early.taxDeposit.id)!];
  expect(d.number).toBe(p.number! + 1);
  expect(d.narration).toBe(`कर जम्मा (गो.भौ.नं. ${String(p.number).replace(/\d/g, (x) => '०१२३४५६७८९'[+x])} को कर कट्टी)`);
  const b = await book();
  expect(b.closing).toEqual(closing);
  const shown = b.months.flatMap((m: { rows: { number: number }[] }) => m.rows).map((r: { number: number }) => r.number);
  expect(shown).toEqual([...shown].sort((x, y) => x - y));
  const next = await make('2083.03.21');
  expect(next.number).toBe(Math.max(...after.map((v) => v.number!)) + 1);
  expect((await as('admin').get('/audit/verify')).body.intact).toBe(true);
});

describe('correcting finalised vouchers', () => {
  const auth = { reason: 'मिति गलत परेको', password: 'Admin12345' };
  const get = async (id: string) => (await as('admin').get(`/vouchers/${id}`)).body;
  const form = (gross: string, dateBs = '2083.03.20', taxCode = 'NON_VAT_FIRM', more: object = {}) => ({ dateBs, narration: 'सुधार परीक्षण', mode: 'PAYMENT', confirmDuplicate: true, payment: { expenseAccountId: head['कार्यालय संचालन'], payees: [{ payeeId: payee.firm, gross, vatIncluded: false, taxCode, ...more }] } });
  const correct = async (id: string, body: object, who = 'admin') => as(who).put(`/vouchers/${id}/correct`, { version: (await get(id)).version, ...auth, ...body });
  const balanced = async () => expect((await as('admin').get(`/reports/trial-balance?fy=${fy}`)).body.balanced).toBe(true);
  let v: { id: string; number: number; taxDeposit: { id: string; number: number } };

  beforeAll(async () => {
    const d = (await as('lekha').post(`/funds/${fund}/vouchers`, form('10000'))).body;
    v = (await as('lekha').post(`/vouchers/${d.id}/approve`, { taxDeposit: { dateBs: '2083.03.22', eftRef: 'T1' } })).body;
  });

  test('needs the setting, the admin, the right password, a reason and the current version', async () => {
    expect((await correct(v.id, form('10000', '2083.03.19'))).body.code).toBe('CORRECTION_OFF');
    expect((await as('lekha').patch('/organization', { editFinalised: true })).status).toBe(403);
    expect((await as('admin').patch('/organization', { editFinalised: true })).body.editFinalised).toBe(true);
    expect((await correct(v.id, form('10000', '2083.03.19'), 'lekha')).status).toBe(403);
    expect((await correct(v.id, { ...form('10000', '2083.03.19'), password: 'nope' })).body.code).toBe('PASSWORD_CURRENT_WRONG');
    expect((await correct(v.id, { ...form('10000', '2083.03.19'), reason: ' ' })).status).toBe(400);
    expect((await correct(v.id, { ...form('10000', '2083.03.19'), version: 999 })).body.code).toBe('VOUCHER_STALE');
    expect((await correct(v.id, form('10000'))).body.code).toBe('CORRECTION_NOTHING');
    expect((await as('admin').get(`/vouchers/${v.id}/revisions`)).body).toEqual([]);
  });

  test('a new date keeps the number, the tax deposit and the money; the change is in the history', async () => {
    const bank = await bankBalance();
    expect((await correct(v.id, form('10000', '2083.03.23'))).body.code).toBe('CORRECTION_AFTER_DEPOSIT');
    expect((await correct(v.id, form('10000', '2083.04.01'))).status).toBeGreaterThanOrEqual(400);
    expect((await correct(v.id, form('10000', '2083.03.10'))).body).toEqual({ id: v.id, number: v.number });
    const now = await get(v.id);
    expect(now).toMatchObject({ number: v.number, status: 'APPROVED', dateBs: '2083.03.10', totalAmount: '10000.00' });
    expect(now.payees[0].depositVoucherId).toBe(v.taxDeposit.id);
    expect(await bankBalance()).toBe(bank);
    const r = (await as('lekha').get(`/vouchers/${v.id}/revisions`)).body;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ revision: 1, reason: auth.reason, editedBy: 'कार्यालय प्रमुख', voucherNumber: v.number, changes: [{ field: 'date', before: ['2083.03.20'], after: ['2083.03.10'] }] });
  });

  test('a new amount corrects the tax deposit too; the tax cannot vanish once deposited', async () => {
    const cents = (x: string) => BigInt(x.replace('.', ''));
    const bank = cents(await bankBalance());
    expect((await correct(v.id, form('20000', '2083.03.10'))).status).toBe(200);
    const [p, d] = [await get(v.id), await get(v.taxDeposit.id)];
    expect(p.payees[0]).toMatchObject({ gross: '20000.00', tds: '300.00', net: '19700.00', depositVoucherId: d.id });
    expect(d).toMatchObject({ number: v.taxDeposit.number, totalAmount: '300.00' });
    expect(d.lines.map((l: { amount: string }) => l.amount)).toEqual(['300.00', '300.00']);
    expect(bank - cents(await bankBalance())).toBe(1000000n);
    await balanced();
    expect((await as('admin').get(`/vouchers/${d.id}/revisions`)).body[0].reason).toContain(auth.reason);
    expect((await correct(v.id, form('20000', '2083.03.10', 'EXEMPT', { tdsOverrideReason: 'कर छुट भएको' }))).body.code).toBe('CORRECTION_TAX_DEPOSITED');
    expect((await get(v.id)).payees[0].tds).toBe('300.00');
  });

  test('a tax deposit: date and text only; income: amount and head', async () => {
    const dep = { mode: 'TAX_DEPOSIT', narration: 'कर दाखिला', eftRef: 'T2' };
    expect((await correct(v.taxDeposit.id, { ...dep, dateBs: '2083.03.09' })).body.code).toBe('TAX_DEPOSIT_BEFORE_PAYMENT');
    expect((await correct(v.taxDeposit.id, form('5'))).body.code).toBe('TAX_DEPOSIT_NOT_EDITABLE');
    expect((await correct(v.taxDeposit.id, { ...dep, dateBs: '2083.03.12' })).status).toBe(200);
    expect(await get(v.taxDeposit.id)).toMatchObject({ dateBs: '2083.03.12', eftRef: 'T2', totalAmount: '300.00' });

    const income = await prisma.voucher.findFirstOrThrow({ where: { mode: 'RECEIPT', status: 'APPROVED', fiscalYearId: fy }, include: { lines: true } });
    const receipt = { revenueAccountId: income.lines.find((l) => l.side === 'CR')!.accountId, depositTo: 'BANK', amount: '1234.50', receivedFrom: 'बैंक' };
    expect((await correct(income.id, { mode: 'RECEIPT', dateBs: '2082.04.03', narration: 'ब्याज', receipt, allowNegative: true })).status).toBe(200);
    expect(await get(income.id)).toMatchObject({ number: income.number, dateBs: '2082.04.03', totalAmount: '1234.50' });
    await balanced();
  });

  test('locked months, the budget and the bank balance are still guarded; the report lists every change', async () => {
    const lock = (locked: boolean) => as('admin').post(`/fiscal-years/${fy}/locks`, { bsYear: 2083, bsMonth: 3, locked });
    await lock(true);
    expect((await correct(v.id, form('20000', '2083.02.10'))).body.code).toBe('PERIOD_LOCKED');
    await lock(false);
    expect((await correct(v.id, form('500000000', '2083.03.10'))).body.code).toBe('BUDGET_EXCEEDED');
    expect((await correct(v.id, { ...form('500000000', '2083.03.10'), allowOverBudget: true })).body.code).toBe('CORRECTION_NEGATIVE');
    expect((await get(v.id)).totalAmount).toBe('20000.00');

    const report = (await as('auditor').get(`/voucher-revisions?fy=${fy}`)).body as { voucherId: string; revision: number }[];
    expect(report.filter((r) => r.voucherId === v.id).map((r) => r.revision)).toEqual([2, 1]);
    expect((await as('lekha').get(`/voucher-revisions?fy=${fy}`)).status).toBe(403);
    expect((await as('admin').get('/audit/verify')).body.intact).toBe(true);
    await as('admin').patch('/organization', { editFinalised: false });
    expect((await correct(v.id, form('20000', '2083.03.11'))).body.code).toBe('CORRECTION_OFF');
  });
});

test('salary: categories, workers and months can be added, edited and removed, apart from the books', async () => {
  const books = async () => [(await as('admin').get(`/reports/cash-book/${fund}?fy=${fy}`)).body, (await as('admin').get(`/reports/trial-balance?fy=${fy}`)).body];
  const before = JSON.stringify(await books());
  const cat = (await as('lekha').post('/salary/categories', { name: 'करार' })).body;
  expect((await as('lekha').post('/salary/categories', { name: 'करार' })).status).toBe(409);
  expect((await as('auditor').post('/salary/categories', { name: 'x' })).status).toBe(403);
  const guard = (await as('lekha').post('/salary/categories', { name: 'सुरक्षा' })).body;
  expect((await as('lekha').patch(`/salary/categories/${guard.id}`, { name: 'सुरक्षाकर्मी' })).body.name).toBe('सुरक्षाकर्मी');
  const add = async (name: string, categoryId: string, monthly: string) => (await as('lekha').post('/salary/workers', { name, categoryId, monthly })).body;
  const [a, b] = [await add('राम', cat.id, '15000'), await add('सीता', guard.id, '12500.50')];
  expect((await as('lekha').del(`/salary/categories/${cat.id}`)).body.code).toBe('SALARY_CATEGORY_IN_USE');

  const m = { y: 2082, m: 5 };
  const rows = async () => (await as('auditor').get('/salary/entries?startYear=2082')).body as { id: string; workerId: string; basic: string; allowance: string; paidOn: string }[];
  expect((await as('lekha').post('/salary/entries/fill', m)).body.count).toBe(2);
  expect((await as('lekha').post('/salary/entries/fill', m)).body.count).toBe(0);
  const own = { ...m, workerId: a.id, basic: '15000', allowance: '500', deduction: '250', paidOn: '2082.05.31', note: 'दशैं' };
  expect((await as('lekha').put('/salary/entries', own)).status).toBe(200);
  expect((await as('lekha').put('/salary/entries', { ...own, deduction: '15500.01' })).body.code).toBe('SALARY_NEGATIVE');
  expect((await as('lekha').put('/salary/entries', { ...own, basic: '-1' })).status).toBe(400);
  // A raise leaves the months already entered as they are.
  await as('lekha').patch(`/salary/workers/${a.id}`, { name: 'राम', categoryId: cat.id, monthly: '20000' });
  expect((await rows()).find((r) => r.workerId === a.id)).toMatchObject({ basic: '15000.00', allowance: '500.00', paidOn: '2082.05.31' });
  expect((await as('lekha').post('/salary/entries/pay', { ...m, paidOn: '2082.06.01' })).body.count).toBe(1);
  expect((await rows()).map((r) => r.paidOn).sort()).toEqual(['2082.05.31', '2082.06.01']);
  expect((await as('lekha').get('/salary/summary')).body.workers).toBe(2);

  expect((await as('lekha').del(`/salary/workers/${b.id}`)).body.result).toBe('hidden');
  expect((await as('lekha').post('/salary/entries/fill', { y: 2082, m: 6 })).body.count).toBe(1);
  for (const r of await rows()) await as('lekha').del(`/salary/entries/${r.id}`).expect(200);
  for (const w of [a, b]) expect((await as('lekha').del(`/salary/workers/${w.id}`)).body.result).toBe('deleted');
  for (const c of [cat, guard]) await as('lekha').del(`/salary/categories/${c.id}`).expect(200);
  expect((await as('lekha').get('/salary')).body).toEqual({ categories: [], workers: [] });
  expect(JSON.stringify(await books())).toBe(before);
});

/** The office's paper voucher of 2083.06.15: खानेपानी टंकी मर्मत 9,42,281 = tax 12,081 + contingency 32,215 + bank 8,97,985. */
test('contingency on an internal capital head: figures of the paper voucher, only where it is ticked', async () => {
  const acc = (await as('admin').post('/accounts', { kind: 'EXPENSE', code: '31159', activityNo: '77', nameNe: 'खानेपानी टंकी मर्मत', nameEn: 'Water tank repair', nature: 'CAPITAL' })).body;
  await as('admin').post('/budget-entries', { fiscalYearId: fy, fundId: capitalFund, type: 'APPROPRIATION', accountId: acc.id, amount: '2000000', note: 'test' }).expect(201);
  const form = (contingencyBp?: number, more: object = {}) => ({ dateBs: '2083.03.15', narration: 'टंकी मर्मत', mode: 'PAYMENT', confirmDuplicate: true, payment: { expenseAccountId: acc.id, contingencyBp, payees: [{ payeeId: payee.vatFirm, gross: '910066', vatIncluded: true, taxCode: 'VAT_SUPPLIER', contingency: !!contingencyBp }], ...more } });
  const url = `/funds/${capitalFund}/vouchers`;
  expect((await as('lekha').post(url, form(400))).body.code).toBe('CONTINGENCY_NOT_ALLOWED');
  expect((await as('lekha').patch(`/accounts/${acc.id}`, { contingencyBp: 400 })).status).toBe(403);
  expect((await as('admin').patch(`/accounts/${head['कार्यालय संचालन']}`, { contingencyBp: 400 })).body.code).toBe('CONTINGENCY_NOT_ALLOWED'); // चालु
  expect((await as('admin').patch(`/accounts/${acc.id}`, { contingencyBp: 400 })).body.contingencyBp).toBe(400);
  expect((await as('lekha').get(`/funds/${capitalFund}/budget-position?fy=${fy}`)).body.find((h: { id: string }) => h.id === acc.id).contingencyBp).toBe(400);

  const pre = (await as('lekha').post(`${url}/preview`, form(400))).body;
  expect(pre.total).toBe('942281.00');
  const made = (await as('lekha').post(url, form(400))).body;
  const v = (await as('admin').get(`/vouchers/${made.id}`)).body;
  const lines = v.lines.map((l: { side: string; accountKind: string; amount: string }) => [l.side, l.accountKind, l.amount]);
  expect(lines).toEqual([['DR', 'EXPENSE', '942281.00'], ['CR', 'BANK', '897985.00'], ['CR', 'TDS_PAYABLE', '12081.00'], ['CR', 'DEPOSIT', '32215.00']]);
  expect(v).toMatchObject({ contingencyBp: 400, totals: { debit: '942281.00', credit: '942281.00' } });
  expect(v.payees[0]).toMatchObject({ gross: '910066.00', net: '897985.00' });
  expect(v.wordsEn).toBe((await as('lekha').post(`${url}/preview`, form())).body.wordsEn); // the payee's amount, as without contingency

  expect((await as('lekha').post(`/vouchers/${v.id}/approve`, { allowNegative: true })).body.status).toBe('APPROVED');
  const h = (await as('lekha').get(`/funds/${capitalFund}/budget-position?fy=${fy}`)).body.find((x: { id: string }) => x.id === acc.id);
  expect(h).toMatchObject({ spent: '942281.00', remaining: '1057719.00' });
  const held = (await as('admin').get('/accounts')).body.find((a: { code: string }) => a.code === 'CONTINGENCY');
  const balance = async () => (await as('lekha').get(`/funds/${capitalFund}/account-balances?fy=${fy}`)).body.find((a: { id: string }) => a.id === held.id).balance;
  expect(await balance()).toBe('-32215.00'); // still owed to the work, lying in the bank
  expect((await as('admin').get(`/reports/trial-balance?fy=${fy}`)).body.balanced).toBe(true);

  // Only the ticked bills count; a tick needs a rate.
  const two = (a: boolean, b: boolean, rate?: number) => form(rate, { payees: [{ payeeId: payee.vatFirm, gross: '910066', vatIncluded: true, taxCode: 'VAT_SUPPLIER', contingency: a }, { payeeId: payee.firm, gross: '10000', vatIncluded: false, taxCode: 'NON_VAT_FIRM', contingency: b }] });
  const total = async (b: object) => (await as('lekha').post(`${url}/preview`, b)).body.total;
  expect([await total(two(true, false, 400)), await total(two(false, true, 400)), await total(two(true, true, 400)), await total(two(false, false, 400))]).toEqual(['952281.00', '920466.00', '952681.00', '920066.00']);
  expect((await as('lekha').post(`${url}/preview`, two(true, false))).body.code).toBe('CONTINGENCY_RATE_REQUIRED');

  // Another rate, and a correction that takes it off again.
  expect((await as('lekha').post(`${url}/preview`, form(250))).body.total).toBe('930201.00'); // 20,134.20 → 20,135
  await as('admin').patch('/organization', { editFinalised: true });
  const c = await as('admin').put(`/vouchers/${v.id}/correct`, { ...form(), version: (await as('admin').get(`/vouchers/${v.id}`)).body.version, reason: 'कन्टिन्जेन्सी नलाग्ने', password: 'Admin12345', allowNegative: true });
  expect(c.status).toBe(200);
  expect((await as('admin').get(`/vouchers/${v.id}`)).body).toMatchObject({ contingencyBp: 0, totalAmount: '910066.00' });
  expect(await balance()).toBe('0.00');
  await as('admin').patch('/organization', { editFinalised: false });
});

test('cash book of a source: capital and recurrent merged, for every user, summing to the two books', async () => {
  const meta = (await as('admin').get('/meta')).body;
  const cents = (x: string) => BigInt(x.replace('.', ''));
  type Book = { opening: { bank: string }; closing: { bank: string; cash: string }; totals: { budgetExpense: string }; months: { rows: { voucherId: string; dateBs: string; bankBalance: string; fund: { source: string } }[] }[] };
  for (const source of ['INTERNAL', 'GRANT']) {
    const ids = meta.funds.filter((f: { source: string }) => f.source === source).map((f: { id: string }) => f.id);
    for (const range of ['', '&from=2082.05.01&to=2082.12.15']) {
      const one: Book[] = [];
      for (const id of ids) one.push((await as('lekha').get(`/reports/cash-book/${id}?fy=${fy}${range}`)).body);
      const r = await as('lekha').get(`/reports/cash-book/source/${source}?fy=${fy}${range}`);
      expect(r.status).toBe(200);
      const both: Book = r.body;
      const sum = (f: (b: Book) => string) => one.reduce((s, b) => s + cents(f(b)), 0n);
      for (const f of [(b: Book) => b.opening.bank, (b: Book) => b.closing.bank, (b: Book) => b.closing.cash, (b: Book) => b.totals.budgetExpense]) expect(cents(f(both))).toBe(sum(f));
      const rows = (b: Book) => b.months.flatMap((m) => m.rows);
      expect(rows(both).map((x) => x.voucherId).sort()).toEqual(one.flatMap(rows).map((x) => x.voucherId).sort());
      expect(rows(both).map((x) => x.dateBs)).toEqual(rows(both).map((x) => x.dateBs).sort());
      if (rows(both).length) expect(rows(both).at(-1)!.bankBalance).toBe(both.closing.bank);
    }
  }
  expect((await as('lekha').get(`/reports/cash-book/source/OTHER?fy=${fy}`)).status).toBe(400);
  expect((await as('lekha').get(`/reports/cash-book?fy=${fy}`)).status).toBe(403); // all funds: admin and auditor only
});

describe('पेस्की', () => {
  type Line = { side: string; accountKind: string; amount: string };
  const url = () => `/funds/${fund}/vouchers`;
  const give = (amount: string, dateBs = '2083.03.01', more: object = {}) => ({ dateBs, narration: 'तालिम खर्चका लागि पेस्की', mode: 'ADVANCE', advance: { payeeId: payee.person, amount, dueBs: '2083.03.20', expenseAccountId: head['कार्यालय संचालन'], ...more } });
  const settle = (advanceId: string, gross: string | null, returned = '0', dateBs = '2083.03.10', more: object = {}) => ({
    dateBs, narration: 'पेस्की फर्छ्यौट', mode: 'SETTLEMENT', confirmDuplicate: true,
    settlement: { advanceId, returned, ...(gross ? { expenseAccountId: head['कार्यालय संचालन'] } : {}), payees: gross ? [{ payeeId: payee.firm, gross, vatIncluded: false, taxCode: 'NON_VAT_FIRM' }] : [], ...more },
  });
  const post = async (body: object) => {
    const c = await as('lekha').post(url(), body);
    if (c.status !== 201) throw new Error(JSON.stringify(c.body));
    const a = await as('lekha').post(`/vouchers/${c.body.id}/approve`);
    if (a.status !== 201) throw new Error(JSON.stringify(a.body));
    return (await as('lekha').get(`/vouchers/${c.body.id}`)).body;
  };
  const lines = (v: { lines: Line[] }) => v.lines.map((l) => [l.side, l.accountKind, l.amount]);
  const code = async (body: object) => (await as('lekha').post(url(), body)).body;
  const state = async () => (await as('auditor').get(`/funds/${fund}/advances?fy=${fy}`)).body as { unnamed: string; advances: { id: string; name: string; outstanding: string; settled: string; settlements: unknown[]; head: { nameNe: string } }[] };
  const find = async (id: string) => (await state()).advances.find((a) => a.id === id)!;
  const spent = async () => (await as('lekha').get(`/funds/${fund}/budget-position?fy=${fy}`)).body.find((h: { id: string }) => h.id === head['कार्यालय संचालन']).spent as string;
  const cents = (x: string) => BigInt(x.replace('.', ''));
  let adv: { id: string };

  test('giving: Dr advance / Cr bank, no expense; the cash book shows it under पेस्की दिएको', async () => {
    const [bank, exp] = [cents(await bankBalance()), await spent()];
    expect((await code(give('50000', '2083.03.01', { dueBs: '2083.02.30' }))).code).toBe('ADVANCE_DUE_BEFORE');
    const v = await post(give('50000'));
    adv = v;
    expect(lines(v)).toEqual([['DR', 'ADVANCE', '50000.00'], ['CR', 'BANK', '50000.00']]);
    expect(v).toMatchObject({ mode: 'ADVANCE', dueBs: '2083.03.20' });
    expect([bank - cents(await bankBalance()), await spent()]).toEqual([5000000n, exp]);
    expect(await find(v.id)).toMatchObject({ name: 'राम बहादुर लिम्बु', outstanding: '50000.00', settled: '0.00', head: { nameNe: 'कार्यालय संचालन' } });
    const row = (await as('admin').get(`/reports/cash-book/${fund}?fy=${fy}`)).body.months.flatMap((m: { rows: { voucherId: string }[] }) => m.rows).find((r: { voucherId: string }) => r.voucherId === v.id);
    expect(row).toMatchObject({ advanceGiven: '50000.00', budgetExpense: '0.00', bankCr: '50000.00' });
  });

  test('a second advance to the same person is warned about until the first is settled', async () => {
    const w = await code(give('1000'));
    expect(w.code).toBe('VOUCHER_WARNINGS');
    expect(w.issues[0]).toMatchObject({ code: 'ADVANCE_UNSETTLED', params: { amount: '50,000.00' } });
    const c = await as('lekha').post(url(), { ...give('1000'), confirmDuplicate: true });
    expect(c.status).toBe(201);
    await as('lekha').post(`/vouchers/${c.body.id}/cancel`, { reason: 'cleanup' }).expect(201);
  });

  test('partly settled by a bill: expense and tax now, the rest stays with the person', async () => {
    expect((await code(settle(adv.id, '10000', '0', '2083.02.30'))).code).toBe('ADVANCE_SETTLED_BEFORE_GIVEN');
    expect((await code(settle(adv.id, null))).code).toBe('ADVANCE_NOTHING');
    expect((await code(settle(payee.firm, '10000'))).code).toBe('ADVANCE_NOT_FOUND');
    expect((await code(settle(adv.id, '10000', '0', '2083.03.10', { expenseAccountId: undefined }))).code).toBe('VOUCHER_INVALID');
    const [bank, exp] = [cents(await bankBalance()), cents(await spent())];
    const v = await post(settle(adv.id, '20000'));
    expect(lines(v)).toEqual([['DR', 'EXPENSE', '20000.00'], ['CR', 'ADVANCE', '19700.00'], ['CR', 'TDS_PAYABLE', '300.00']]);
    expect(v.advance).toMatchObject({ id: adv.id, payees: [{ name: 'राम बहादुर लिम्बु' }] });
    expect([bank - cents(await bankBalance()), cents(await spent()) - exp]).toEqual([0n, 2000000n]);
    expect(await find(adv.id)).toMatchObject({ settled: '19700.00', outstanding: '30300.00' });
    const due = (await as('lekha').get(`/funds/${fund}/tds/pending?fy=${fy}`)).body as { voucherId: string; tds: string }[];
    expect(due.find((r) => r.voucherId === v.id)?.tds).toBe('300.00'); // the tax is deposited like any other
  });

  test('money returned; and a settlement overtaken by another is refused when finalised', async () => {
    expect((await code(settle(adv.id, '10000', '20451'))).code).toBe('ADVANCE_RETURN_TOO_MUCH');
    const late = (await as('lekha').post(url(), settle(adv.id, null, '30000'))).body;
    const bank = cents(await bankBalance());
    const v = await post(settle(adv.id, null, '10300'));
    expect(lines(v)).toEqual([['DR', 'BANK', '10300.00'], ['CR', 'ADVANCE', '10300.00']]);
    expect(cents(await bankBalance()) - bank).toBe(1030000n);
    expect((await as('lekha').post(`/vouchers/${late.id}/approve`)).body).toMatchObject({ code: 'ADVANCE_CHANGED', params: { left: '20,000.00' } });
    await as('lekha').post(`/vouchers/${late.id}/cancel`, { reason: 'cleanup' }).expect(201);
  });

  test('bills above the advance: the bank pays the rest, the advance is closed', async () => {
    const bank = cents(await bankBalance());
    const v = await post(settle(adv.id, '30000', '0', '2083.03.12'));
    expect(lines(v)).toEqual([['DR', 'EXPENSE', '30000.00'], ['CR', 'ADVANCE', '20000.00'], ['CR', 'TDS_PAYABLE', '450.00'], ['CR', 'BANK', '9550.00']]);
    expect(bank - cents(await bankBalance())).toBe(955000n);
    const a = await find(adv.id);
    expect(a).toMatchObject({ settled: '50000.00', outstanding: '0.00' });
    expect(a.settlements).toHaveLength(3);
    expect((await code(settle(adv.id, '5'))).code).toBe('ADVANCE_CLOSED');
    expect((await state()).unnamed).toBe('0.00'); // the page agrees with the ledger
    expect((await as('admin').get(`/reports/trial-balance?fy=${fy}`)).body.balanced).toBe(true);
  });

  test('corrections: a payment that was really an advance; a settled advance stays large enough', async () => {
    await as('admin').patch('/organization', { editFinalised: true });
    const correct = async (id: string, body: object) => as('admin').put(`/vouchers/${id}/correct`, { ...body, version: (await as('admin').get(`/vouchers/${id}`)).body.version, reason: 'पेस्की हो', password: 'Admin12345', allowNegative: true });
    expect((await correct(adv.id, give('49999'))).body.code).toBe('ADVANCE_HAS_SETTLEMENT');
    expect((await correct(adv.id, give('50000', '2083.03.11'))).body.code).toBe('ADVANCE_HAS_SETTLEMENT');
    expect((await correct(adv.id, give('50000', '2083.02.25'))).status).toBe(200);

    const exempt = { payeeId: payee.person, gross: '2000', vatIncluded: false, taxCode: 'EXEMPT', tdsOverrideReason: 'पेस्की भएकाले' };
    const exp = cents(await spent());
    const p = await post({ dateBs: '2083.03.02', narration: 'पर्व पूजाका लागि पेस्की', mode: 'PAYMENT', confirmDuplicate: true, payment: { expenseAccountId: head['कार्यालय संचालन'], payees: [exempt] } });
    expect(cents(await spent()) - exp).toBe(200000n);
    expect((await correct(p.id, { ...give('2000', '2083.03.02'), confirmDuplicate: true })).status).toBe(200);
    expect(cents(await spent())).toBe(exp);
    expect(await find(p.id)).toMatchObject({ outstanding: '2000.00' });
    await as('admin').patch('/organization', { editFinalised: false });
  });

  test('the recycle bin keeps an advance and its settlements together', async () => {
    const bin = (await as('admin').post('/recycle-bin', { password: 'Admin12345' })).body.id;
    const r = await as('admin').post(`/recycle-bin/${bin}/restore`, { ids: [adv.id] });
    expect(r.body.count).toBe(5); // the advance, its three settlements and the cancelled one
    expect(await find(adv.id)).toMatchObject({ outstanding: '0.00' });
    await as('admin').post(`/recycle-bin/${bin}/restore`).expect(201);
    expect((await as('admin').get('/audit/verify')).body.intact).toBe(true);
  });
});

// Last on purpose: it leaves the shared bank account below zero.
test('a payment above the bank balance can be finalised once confirmed, and the confirmation is audited', async () => {
  const amount = '999999999';
  await as('admin').post('/budget-entries', { fiscalYearId: fy, fundId: fund, type: 'ADDITIONAL', accountId: head['कार्यालय संचालन'], amount, note: 'test' }).expect(201);
  const c = await as('lekha').post(`/funds/${fund}/vouchers`, { dateBs: '2083.03.30', narration: 'x', mode: 'MANUAL', lines: [{ side: 'DR', accountId: head['कार्यालय संचालन'], amount }, { side: 'CR', accountId: head.BANK, amount }] });
  expect((await as('lekha').post(`/vouchers/${c.body.id}/approve`)).body.code).toBe('INSUFFICIENT_BALANCE');
  const a = await as('lekha').post(`/vouchers/${c.body.id}/approve`, { allowNegative: true });
  expect(a.status).toBe(201);
  expect(a.body.status).toBe('APPROVED');
  const log = await prisma.auditLog.findFirst({ where: { entityId: c.body.id, action: 'APPROVE' } });
  expect(log?.after).toMatchObject({ allowNegative: true });
});
