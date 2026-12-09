// आ.व. ०८३/८४ आन्तरिक तर्फको वार्षिक कार्यक्रम विवरण → budget of the आन्तरिक funds, FY 2083/84.
// Goes through /budget-import: existing heads (same code/activity no.) are reused and renamed to the
// programme's wording; missing heads are created as आन्तरिक heads; the budget is SET to these amounts
// (re-running changes nothing). Codes of new heads are PROVISIONAL.
//
// Usage: node scripts/load-internal-programme-2083.js <site-url> <admin-username> <admin-password> [--apply]
//   without --apply it only shows the preview.

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const [site, username, password] = args.filter((a) => !a.startsWith('--'));
if (!site || !username || !password) {
  console.error('Usage: node scripts/load-internal-programme-2083.js <site-url> <admin-username> <admin-password> [--apply]');
  process.exit(1);
}
const API = `${site.replace(/\/$/, '')}/api`;

// [code, activityNo, nameNe, nameEn, rupees] — row order as on the paper (क्र.सं. १–२४).
const RECURRENT = [
  ['22411', '1', 'परामर्श सेवा', 'Consultancy services', 600000],
  ['22413', '1', 'सेवा करार/ज्यालादारी शुल्क', 'Service contract / daily wages', 2400000],
  ['22711', '1', 'अतिथि सत्कार', 'Guest hospitality', 500000],
  ['22721', '1', 'बैठक भत्ता/खाजा', 'Meeting allowance / refreshments', 500000],
  ['22311', '1', 'कार्यालय संचालन', 'Office operation', 2500000],
  ['22221', '1', 'मेसिनरी औजार मर्मत', 'Machinery & tools repair', 500000],
  ['22522', '1', 'पाथीभरा संगीत रेडियो कार्यक्रम', 'Pathibhara music radio programme', 500000],
  ['22522', '2', 'पाथीभरा परिचय पुस्तक प्रकाशन', 'Pathibhara introduction book publication', 1000000],
  ['22212', '4', 'इन्धन खर्च (डिजेल/पेट्रोल)', 'Fuel (diesel / petrol)', 150000],
  ['22522', '3', 'सुरक्षाकर्मी खाजा खर्च', 'Security personnel refreshments', 1200000],
  ['22522', '4', 'ज्याला/ढुवानी/भेटी व्यवस्थापन', 'Wages / transport / offerings management', 600000],
  ['22522', '5', 'औषधी खरिद', 'Medicine purchase', 500000],
  ['22412', '1', 'सूचना प्रविधि व्यवस्थापन', 'IT management', 800000],
  ['22522', '16', 'विशेष पर्व पूजा', 'Special festival worship', 500000],
  ['22315', '1', 'अनलाइन पत्र पत्रिका विज्ञापन', 'Online news media advertising', 300000],
  ['22522', '17', 'लागू औषध विरुद्ध सचेतना कार्यक्रम Hope For All', 'Anti-drug awareness programme (Hope For All)', 500000],
  ['22522', '18', 'मिडिया तालिम संचालन', 'Media training', 600000],
  ['22522', '19', '"राष्ट्रिय सम्पदाको रत्न पाथीभरा" निबन्ध प्रतियोगिता विद्यालय स्तरीय', 'School-level essay competition on Pathibhara', 300000],
  ['22522', '20', 'जिल्ला व्यवसायीको सहकार्यमा अतिरिक्त क्रियाकलाप', 'Extra activities with district businesses', 300000],
  ['22522', '21', 'साहित्य सृजना र पाथीभरा', 'Literary creation and Pathibhara', 300000],
  ['22522', '22', 'पाथीभरा गीत निर्माण तथा प्रसारण', 'Pathibhara song production & broadcast', 300000],
  ['22522', '23', 'पाथीभरा प्रचार प्रसारको लागि अन्तरक्रिया कार्यक्रम', 'Interaction programme for Pathibhara publicity', 300000],
  ['22612', '1', 'समन्वय अध्ययन अवलोकन भ्रमण', 'Coordination study / observation tour', 700000],
  ['22522', '24', 'सिजनको समयमा निःशुल्क चिया बिस्कुट वितरण', 'Free tea & biscuits during the season', 1000000],
  ['22522', '25', 'अशक्त अपाङ्ग सहायता कार्यक्रम', 'Support programme for the disabled', 1000000],
];
const CAPITAL = [['31122', '1', 'फर्निचर/मेसिनरी/औजार खरिद', 'Furniture / machinery / tools purchase', 1000000]];

let token;
async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

(async () => {
  token = (await call('POST', '/auth/login', { username, password })).token;
  const meta = await call('GET', '/meta');
  let fy = meta.fiscalYears.find((f) => f.startYear === 2083);
  if (!fy) fy = await call('POST', '/fiscal-years', { startYear: 2083 });
  for (const [nature, list] of [['RECURRENT', RECURRENT], ['CAPITAL', CAPITAL]]) {
    const fund = meta.funds.find((f) => f.source === 'INTERNAL' && f.nature === nature);
    const rows = list.map(([code, activityNo, nameNe, nameEn, rupees], i) => ({ line: i + 1, code, activityNo, nameNe, nameEn, amount: `${rupees}.00` }));
    const r = await call('POST', '/budget-import', { fiscalYearId: fy.id, fundId: fund.id, apply: APPLY, note: 'आ.व. ०८३/८४ आन्तरिक तर्फको वार्षिक कार्यक्रम', rows });
    console.log(`\n${fund.nameNe} — FY ${fy.code} — ${APPLY ? (r.applied ? 'APPLIED' : 'NOT applied (errors)') : 'preview'}`);
    let total = 0;
    for (const x of r.rows) {
      total += Number(x.to);
      console.log(`  ${String(x.line).padStart(2)} ${x.code}/${x.activityNo} ${x.nameNe} | ${x.action} | ${x.from} → ${x.to}${x.error ? '  ✗ ' + x.error : ''}`);
    }
    console.log(`  Total: ${total.toLocaleString('en-IN')}`);
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
