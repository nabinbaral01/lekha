// Loads the annual programme of the Province Government grant for FY 2083/84
// (प्रदेश सरकारको अनुदानको वार्षिक कार्यक्रम विवरण, आ.व. ०८३/८४) into a running site as budget:
//   - creates FY 2083/84 if missing
//   - creates the expense heads that do not exist yet (codes are PROVISIONAL — verify with the रातो किताब)
//   - with --with-budget: also adds one विनियोजन (APPROPRIATION) per head (default: topics only, no amounts)
// Uses the normal API, so everything is validated and written to the audit trail. Safe to re-run:
// a head that already has this programme's appropriation is skipped.
//
// Usage: node scripts/load-annual-programme.js <site-url> <admin-username> <admin-password> [--with-budget]
//   e.g. node scripts/load-annual-programme.js http://localhost:5173 admin Admin12345

const args = process.argv.slice(2);
const WITH_BUDGET = args.includes('--with-budget');
const [site, username, password] = args.filter((a) => !a.startsWith('--'));
if (!site || !username || !password) {
  console.error('Usage: node scripts/load-annual-programme.js <site-url> <admin-username> <admin-password>');
  process.exit(1);
}
const API = `${site.replace(/\/$/, '')}/api`;
const NOTE = 'प्रदेश सरकारको अनुदानको वार्षिक कार्यक्रम आ.व. ०८३/८४';
const FY_START = 2083;

// [code, activityNo, nameNe, nameEn, amount in rupees] — names exactly as written in the programme.
// The heads are marked as अनुदान (GRANT) heads: in the अनुदान funds the voucher entry lists only them,
// and they never appear in the आन्तरिक funds. A GRANT head with exactly this name is reused.
const RECURRENT = [
  ['21111', '2', 'कर्मचारी तलब/भत्ता', 'Staff salary / allowances', 830000],
  ['22212', '3', 'कार्यालय प्रयोजनको यातायात खर्च', 'Transport for office use', 300000],
  ['22611', '2', 'भ्रमण/अनुगमन', 'Travel / monitoring', 200000],
  ['22711', '4', 'अतिथि सत्कार', 'Guest hospitality', 300000],
  ['22721', '2', 'बैठक भत्ता/खाजा', 'Meeting allowance / refreshments', 300000],
  ['22311', '3', 'कार्यालय संचालन', 'Office operation', 500000],
  ['22522', '12', 'त्रैमासिक प्रगति समिक्षा', 'Quarterly progress review', 300000],
  ['22221', '2', 'मेशिनरी औजार मर्मत', 'Machinery & tools repair', 200000],
  ['22522', '13', 'धार्मिक सहिष्णुताको लागि अन्तरकृया कार्यक्रम', 'Interaction programme for religious tolerance', 500000],
  ['22212', '2', 'इन्धन खर्च (डिजेल/पेट्रोल)', 'Fuel (diesel / petrol)', 200000],
  ['22412', '3', 'वेबसाइट/डिजिटल सूचना प्रणाली विकास', 'Website / digital information system development', 300000],
  ['22412', '4', 'मोबाइल एप्स निर्माण', 'Mobile app development', 100000],
  ['22522', '15', 'औषधी खरिद', 'Medicine purchase', 500000],
  ['22522', '14', 'ब्रोसियर छपाई (प्रचार-प्रसार सामग्री)', 'Brochure printing (publicity material)', 120000],
  ['22711', '3', 'विविध/भैपरी खर्च', 'Miscellaneous / contingency', 35000],
];
const CAPITAL = [['31151', '3', 'पाथीभरा पदमार्ग फाइबर ट्रस निर्माण', 'Pathibhara trail fibre truss construction', 2500000]];
const PAPER_TOTAL = { RECURRENT: 5000000, CAPITAL: 2500000 };

let token;
async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return data;
}

(async () => {
  token = (await call('POST', '/auth/login', { username, password })).token;
  let meta = await call('GET', '/meta');
  let fy = meta.fiscalYears.find((f) => f.startYear === FY_START);
  if (!fy) {
    fy = await call('POST', '/fiscal-years', { startYear: FY_START });
    console.log(`Created fiscal year ${fy.code}`);
  }
  const accounts = await call('GET', '/accounts?kind=EXPENSE');

  for (const [nature, rows] of [['RECURRENT', RECURRENT], ['CAPITAL', CAPITAL]]) {
    const fund = meta.funds.find((f) => f.source === 'GRANT' && f.nature === nature);
    const existing = await call('GET', `/budget-entries?fy=${fy.id}&fund=${fund.id}`);
    let total = 0;
    console.log(`\n${fund.nameNe} (${fund.nameEn}) — FY ${fy.code}`);
    for (const [code, act, nameNe, nameEn, rupees] of rows) {
      total += rupees;
      let head = accounts.find((a) => a.nature === nature && a.source === 'GRANT' && a.nameNe === nameNe);
      if (!head) {
        head = await call('POST', '/accounts', { kind: 'EXPENSE', code, activityNo: act, nameNe, nameEn, nature, source: 'GRANT' });
        accounts.push(head);
        console.log(`  + new head ${code}/${act} ${nameNe}`);
      }
      if (!WITH_BUDGET) {
        console.log(`  · ${head.code}/${head.activityNo} ${head.nameNe}`);
        continue;
      }
      if (existing.some((e) => e.accountId === head.id && e.type === 'APPROPRIATION' && e.note === NOTE)) {
        console.log(`  = already loaded: ${nameNe}`);
        continue;
      }
      await call('POST', '/budget-entries', { fiscalYearId: fy.id, fundId: fund.id, type: 'APPROPRIATION', accountId: head.id, amount: `${rupees}.00`, note: NOTE });
      console.log(`  ✓ ${head.code}/${head.activityNo} ${head.nameNe}: ${rupees.toLocaleString('en-IN')}`);
    }
    if (!WITH_BUDGET) continue;
    const paper = PAPER_TOTAL[nature];
    console.log(`  Total entered: ${total.toLocaleString('en-IN')}   Paper total: ${paper.toLocaleString('en-IN')}${total === paper ? '' : `   ⚠ difference ${(paper - total).toLocaleString('en-IN')}`}`);
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
