const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  isFounderSalesperson,
  defaultTakeCommission,
  computeCompanyNet,
} = require('../lib/pricing');
const preview = require('../lib/screenshotPreview');

const root = path.join(__dirname, '..');
const appSrc = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const gsSrc = fs.readFileSync(path.join(root, 'google-apps-script', 'Code.gs'), 'utf8');

test('isFounderSalesperson recognizes goodsir1 / goodsir2 only (case-insensitive, trimmed)', () => {
  assert.equal(isFounderSalesperson('goodsir1'), true);
  assert.equal(isFounderSalesperson('goodsir2'), true);
  assert.equal(isFounderSalesperson('GoodSir1'), true);
  assert.equal(isFounderSalesperson('  GOODSIR2 '), true);
  assert.equal(isFounderSalesperson('salesA'), false);
  assert.equal(isFounderSalesperson('goodsir4'), false);
  assert.equal(isFounderSalesperson(''), false);
  assert.equal(isFounderSalesperson(null), false);
  assert.equal(defaultTakeCommission('goodsir1'), false);
  assert.equal(defaultTakeCommission('goodsir2'), false);
  assert.equal(defaultTakeCommission('salesA'), true);
});

test('computeCompanyNet: commission on (normal sales default)', () => {
  const base = { officialPrice: 1899, commission: 100, takeCommission: true };
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: 2000 }), { amount: 1799, reason: 'official-minus-commission' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: 1899 }), { amount: 1799, reason: 'official-minus-commission' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: 1850 }), { amount: 1799, reason: 'official-minus-commission' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: 1799 }), { amount: 1799, reason: 'official-minus-commission' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: 1400 }), { amount: 1400, reason: 'discount-exceeds-commission' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: '' }), { amount: 1799, reason: 'official-minus-commission' });
  assert.equal(computeCompanyNet({ officialPrice: 269, commission: 50, sellingPrice: 250, takeCommission: true }).amount, 219);
  assert.equal(computeCompanyNet({ officialPrice: 269, commission: 50, sellingPrice: 200, takeCommission: true }).amount, 200);
});

test('computeCompanyNet: commission off (founder default or toggled off)', () => {
  const base = { officialPrice: 1899, commission: 100, takeCommission: false };
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: 1400 }), { amount: 1400, reason: 'no-commission-selling' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: 2000 }), { amount: 2000, reason: 'no-commission-selling' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: '1899' }), { amount: 1899, reason: 'no-commission-selling' });
  assert.deepEqual(computeCompanyNet({ ...base, sellingPrice: '' }), { amount: 1899, reason: 'no-commission-official' });
});

test('computeCompanyNet: unpriced plan (e.g. Gemini / Grok)', () => {
  assert.deepEqual(computeCompanyNet({ officialPrice: null, commission: null, sellingPrice: 500, takeCommission: false }), { amount: 500, reason: 'no-commission-selling' });
  assert.deepEqual(computeCompanyNet({ sellingPrice: 500, takeCommission: true }), { amount: null, reason: 'unpriced' });
  assert.deepEqual(computeCompanyNet({ sellingPrice: '', takeCommission: false }), { amount: null, reason: 'unpriced' });
});

function loadFrontendHelpers() {
  const start = appSrc.indexOf('  const PRICING_PROVIDERS = [');
  const end = appSrc.indexOf('  function formatHelperMoney(');
  assert.ok(start > 0 && end > start);
  const sStart = appSrc.indexOf('  const DRIVE_FILE_ID_RE = /^');
  const sEnd = appSrc.indexOf('  const driveScreenshotCache = new Map();');
  assert.ok(sStart > 0 && sEnd > sStart);
  const context = { state: { user: null }, URL };
  vm.createContext(context);
  vm.runInContext(
    appSrc.slice(start, end) +
      '\n' +
      appSrc.slice(sStart, sEnd) +
      '\nthis.__api = { isFounderSalesperson, defaultTakeCommission, computeCompanyNet, extractDriveFileId, drivePreviewFallbackUrls, screenshotOriginalHref };',
    context
  );
  return context.__api;
}

test('Frontend commission helpers match lib/pricing.js', () => {
  const f = loadFrontendHelpers();
  for (const u of ['goodsir1', 'goodsir2', 'GoodSir1', ' salesA ', '']) {
    assert.equal(f.isFounderSalesperson(u), isFounderSalesperson(u), u);
    assert.equal(f.defaultTakeCommission(u), defaultTakeCommission(u), u);
  }
  for (const takeCommission of [true, false]) {
    for (const sellingPrice of [2000, 1899, 1850, 1799, 1400, '', 0]) {
      const args = { officialPrice: 1899, commission: 100, sellingPrice, takeCommission };
      assert.deepEqual(
        JSON.parse(JSON.stringify(f.computeCompanyNet(args))),
        computeCompanyNet(args),
        JSON.stringify(args)
      );
    }
  }
  const unpriced = { sellingPrice: 500, takeCommission: false };
  assert.deepEqual(JSON.parse(JSON.stringify(f.computeCompanyNet(unpriced))), computeCompanyNet(unpriced));
});

test('Screenshot URL conversion extracts Drive file ids and keeps viewer link', () => {
  const id = '1QvAUJqyqJdAqnyycxJnYPg0rBzCCLvXp';
  const urls = [
    'https://drive.google.com/file/d/' + id + '/view?usp=drivesdk',
    'https://drive.google.com/open?id=' + id,
    'https://drive.google.com/uc?export=view&id=' + id,
    'https://drive.google.com/thumbnail?id=' + id + '&sz=w1600',
    'https://lh3.googleusercontent.com/d/' + id,
  ];
  const f = loadFrontendHelpers();
  for (const u of urls) {
    assert.equal(preview.extractDriveFileId(u), id, u);
    assert.equal(f.extractDriveFileId(u), id, u);
    assert.equal(preview.screenshotOriginalHref(u), 'https://drive.google.com/file/d/' + id + '/view');
    assert.equal(f.screenshotOriginalHref(u), 'https://drive.google.com/file/d/' + id + '/view');
  }
  for (const u of ['/uploads/screenshots/a/b.png', 'data:image/png;base64,AAAA', 'blob:http://x/1', '', 'https://example.com/file/d/abcdefghijk/view']) {
    assert.equal(preview.extractDriveFileId(u), '', u);
    assert.equal(f.extractDriveFileId(u), '', u);
    assert.equal(preview.screenshotOriginalHref(u), u);
  }
  assert.deepEqual(preview.drivePreviewFallbackUrls(id), [
    'https://drive.google.com/thumbnail?id=' + id + '&sz=w1600',
    'https://lh3.googleusercontent.com/d/' + id,
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.drivePreviewFallbackUrls(id))), preview.drivePreviewFallbackUrls(id));
});

test('Preview modal uses authenticated backend for private Drive screenshots', () => {
  assert.match(appSrc, /\/api\/screenshots\/preview/);
  assert.match(appSrc, /action: 'getScreenshotData'/);
  assert.match(appSrc, /link\.href = screenshotOriginalHref\(href\)/);
  assert.match(gsSrc, /action === 'getScreenshotData'/);
  assert.match(gsSrc, /isScreenshotFileInRoot\(file, root\)/);
  assert.match(gsSrc, /setSharing\(DriveApp\.Access\.PRIVATE/);
  assert.match(gsSrc.split('\n')[1], /v22/);
});

test('New order form has commission toggle and wires it into company received sync', () => {
  assert.match(htmlSrc, /name="takeCommission" value="是"/);
  assert.match(htmlSrc, /name="takeCommission" value="否"/);
  assert.match(htmlSrc, /是否拿销售提成/);
  assert.match(appSrc, /e\.target\.name === 'takeCommission'/);
  assert.match(appSrc, /applyDefaultTakeCommission\(\)/);
});

function runSync({ username, take, plan = 'Claude', planDetail = 'Max', warrantyTier = 'Yes', price = '', value = '', manual = false }) {
  const start = appSrc.indexOf('  function syncCompanyReceivedField(');
  const end = appSrc.indexOf('  function syncPaymentScreenshotRequirement(');
  const block = appSrc.slice(start, end);
  const input = { value, disabled: false, placeholder: '' };
  const helper = { textContent: '', className: '' };
  const radios = [
    { value: '是', checked: take !== '否', disabled: false },
    { value: '否', checked: take === '否', disabled: false },
  ];
  const group = { classList: { toggle() {} }, querySelectorAll: () => radios };
  const elements = {
    'register-form': {},
    'reg-companyReceivedAmount': input,
    'reg-company-received-helper': helper,
    'reg-take-commission-group': group,
  };
  const state = {
    pricing: null,
    user: { username },
    companyReceivedManualOverride: manual,
    applyingAutoCompanyReceived: false,
  };
  const context = {
    state,
    $: (id) => elements[id] || null,
    document: {
      querySelector: () => radios.find((r) => r.checked) || null,
    },
    readFormValues: () => ({ paid: '是', plan, planDetail, warrantyTier, price, currency: 'CNY' }),
    formatPrice: (n) => String(n),
    formatHelperMoney: (n) => '¥' + n,
  };
  vm.createContext(context);
  const pricingStart = appSrc.indexOf('  const PRICING_PROVIDERS = [');
  vm.runInContext(
    appSrc.slice(pricingStart, appSrc.indexOf('  function formatHelperMoney(')) + '\n' + block + '\nsyncCompanyReceivedField();',
    context
  );
  return { value: input.value, helper: helper.textContent };
}

test('New order company received: founder default (commission off) uses selling price', () => {
  const r = runSync({ username: 'goodsir2', take: '否', price: '1400' });
  assert.equal(r.value, '1400');
  assert.match(r.helper, /创始人免提成：按成交价 ¥1400/);
});

test('New order company received: sales with commission, discounted below floor uses selling price', () => {
  const r = runSync({ username: 'salesA', take: '是', price: '1400' });
  assert.equal(r.value, '1400');
  assert.match(r.helper, /低于定价且差额超提成：按成交价 ¥1400/);
});

test('New order company received: sales with commission at official price keeps official - commission', () => {
  const r = runSync({ username: 'salesA', take: '是', price: '1899' });
  assert.equal(r.value, '1799');
  assert.match(r.helper, /官方定价 ¥1899 - 提成 ¥100 = ¥1799/);
});

test('New order company received: manual override is preserved', () => {
  const r = runSync({ username: 'goodsir1', take: '否', price: '1400', value: '1234', manual: true });
  assert.equal(r.value, '1234');
  assert.match(r.helper, /已手动修改公司实收/);
});
