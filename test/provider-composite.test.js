const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  parsePricingSheetValues,
  extractPlanCatalog,
  lookupOfficialCompanyNet,
  splitPricingPlanLabel,
} = require('../lib/pricing');
const {
  TRANSACTION_HEADERS,
  transactionToRow,
  rowToTransaction,
  buildInitialTransactionFromRecord,
  buildOffsetRefundTransaction,
  buildBaselineInitial,
} = require('../lib/transactions');
const {
  buildScreenshotFileName,
  buildScreenshotRelativePath,
  screenshotRelativePathFromUrl,
  isSafeScreenshotRelativePath,
  LocalScreenshotStore,
} = require('../lib/screenshots');

const TINY_PNG_BASE64 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e0kgAAAABJRU5ErkJggg==';

const LIVE_PRICING_ROWS = [
  ['GoodSir Official Sales Pricing', '', '', '', ''],
  ['1. Claude Monthly Subscriptions (CNY)', '', '', '', ''],
  ['Plan', 'No Warranty (CNY)', '10-Day 50% Warranty (CNY)', 'Sales Commission (CNY)', 'Notes'],
  ['Claude Pro', '249', '379', '30', ''],
  ['Claude Max', '1,199', '1,899', '100', ''],
  ['Claude Ultra (Standalone)', '2299', '3999', '150', ''],
  ['', '', '', '', ''],
  ['2. ChatGPT Monthly Subscriptions (CNY)', '', '', '', ''],
  ['Plan', 'No Warranty (CNY)', '10-Day 50% Warranty (CNY)', 'Sales Commission (CNY)', 'Notes'],
  ['ChatGPT Plus', '199', '300', '20', ''],
  ['ChatGPT Business', '299', '459', '20', ''],
  ['ChatGPT Pro 100', '1099', '1749', '70', ''],
  ['ChatGPT Pro 200', '1699', '2749', '100', ''],
  ['ChatGPT Pro 500', '4799', '7999', '100', ''],
];

function livePricing() {
  const parsed = parsePricingSheetValues(LIVE_PRICING_ROWS);
  return { sections: parsed.sections };
}

test('Pricing catalog parses live provider-prefixed labels', () => {
  const catalog = extractPlanCatalog(livePricing());
  assert.deepEqual(catalog.Claude.Pro, { commission: 30, prices: { No: 249, Yes: 379 } });
  assert.deepEqual(catalog.Claude.Max, { commission: 100, prices: { No: 1199, Yes: 1899 } });
  assert.deepEqual(catalog.Claude.Ultra, { commission: 150, prices: { No: 2299, Yes: 3999 } });
  assert.deepEqual(catalog.ChatGPT.Plus, { commission: 20, prices: { No: 199, Yes: 300 } });
  assert.deepEqual(catalog.ChatGPT.Business, { commission: 20, prices: { No: 299, Yes: 459 } });
  assert.deepEqual(catalog.ChatGPT['Pro 100'], { commission: 70, prices: { No: 1099, Yes: 1749 } });
  assert.deepEqual(catalog.ChatGPT['Pro 200'], { commission: 100, prices: { No: 1699, Yes: 2749 } });
  assert.deepEqual(catalog.ChatGPT['Pro 500'], { commission: 100, prices: { No: 4799, Yes: 7999 } });
  assert.equal(catalog.Pro, undefined, 'catalog is keyed by provider, not bare plan');

  assert.deepEqual(splitPricingPlanLabel('Claude Ultra (Standalone)'), { provider: 'Claude', planDetail: 'ultra' });
  assert.deepEqual(splitPricingPlanLabel('ChatGPT Pro 200'), { provider: 'ChatGPT', planDetail: 'pro 200' });
  assert.deepEqual(splitPricingPlanLabel('Pro', '1. Claude Monthly Subscriptions (CNY)'), {
    provider: 'Claude',
    planDetail: 'pro',
  });
  assert.deepEqual(splitPricingPlanLabel('Plus', '2. ChatGPT Monthly Subscriptions (CNY)'), {
    provider: 'ChatGPT',
    planDetail: 'plus',
  });
});

test('Composite (Provider, Plan, Warranty Tier) lookup returns provider-specific net amounts', () => {
  const pricing = livePricing();
  const cases = [
    ['Claude', 'Pro', 'No', 219],
    ['Claude', 'Pro', 'Yes', 349],
    ['Claude', 'Max', 'No', 1099],
    ['Claude', 'Max', 'Yes', 1799],
    ['Claude', 'Ultra', 'No', 2149],
    ['Claude', 'Ultra', 'Yes', 3849],
    ['ChatGPT', 'Plus', 'No', 179],
    ['ChatGPT', 'Plus', 'Yes', 280],
    ['ChatGPT', 'Business', 'No', 279],
    ['ChatGPT', 'Business', 'Yes', 439],
    ['ChatGPT', 'Pro 100', 'No', 1029],
    ['ChatGPT', 'Pro 100', 'Yes', 1679],
    ['ChatGPT', 'Pro 200', 'No', 1599],
    ['ChatGPT', 'Pro 200', 'Yes', 2649],
    ['ChatGPT', 'Pro 500', 'No', 4699],
    ['ChatGPT', 'Pro 500', 'Yes', 7899],
  ];
  for (const [provider, planDetail, tier, expected] of cases) {
    const deal = lookupOfficialCompanyNet(pricing, provider, planDetail, tier);
    assert.ok(deal, `${provider} ${planDetail} ${tier} should resolve`);
    assert.equal(deal.companyReceivedAmount, expected, `${provider} ${planDetail} ${tier}`);
    assert.equal(deal.provider, provider);
  }

  // Gemini / Grok share plan names like "Pro" / "Ultra" with Claude but have no price rows.
  assert.equal(lookupOfficialCompanyNet(pricing, 'Gemini', 'Pro', 'No'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, 'Gemini', 'Ultra 5X', 'Yes'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, 'Grok', 'Ultra', 'Yes'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, 'Grok', 'Premium', 'No'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, 'TBD', 'Pro', 'No'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, 'ChatGPT', 'Pro', 'No'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, 'Claude', 'Plus', 'No'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, '', 'Pro', 'No'), null);
  assert.equal(lookupOfficialCompanyNet(pricing, 'Claude', 'Pro', ''), null);
});

test('Defaults cover ChatGPT and Claude when the Pricing tab is unavailable', () => {
  assert.equal(lookupOfficialCompanyNet(null, 'ChatGPT', 'Pro 100', 'Yes').companyReceivedAmount, 1679);
  assert.equal(lookupOfficialCompanyNet(null, 'Claude', 'Max', 'No').companyReceivedAmount, 1099);
  assert.equal(lookupOfficialCompanyNet(null, 'Gemini', 'Pro', 'No'), null);
});

test('Live sheet overrides beat defaults for the matching provider only', () => {
  const parsed = parsePricingSheetValues([
    ['Pricing'],
    ['1. Claude'],
    ['Plan', 'No Warranty (CNY)', '10-Day 50% Warranty (CNY)', 'Sales Commission (CNY)'],
    ['Claude Pro', '259', '389', '35'],
    ['2. ChatGPT'],
    ['Plan', 'No Warranty (CNY)', '10-Day 50% Warranty (CNY)', 'Sales Commission (CNY)'],
    ['ChatGPT Plus', '209', '310', '25'],
  ]);
  const pricing = { sections: parsed.sections };
  assert.equal(lookupOfficialCompanyNet(pricing, 'Claude', 'Pro', 'Yes').companyReceivedAmount, 354);
  assert.equal(lookupOfficialCompanyNet(pricing, 'ChatGPT', 'Plus', 'No').companyReceivedAmount, 184);
  // ChatGPT Pro 100 not listed live -> falls back to defaults
  assert.equal(lookupOfficialCompanyNet(pricing, 'ChatGPT', 'Pro 100', 'No').companyReceivedAmount, 1029);
});

function loadFrontendPricing(pricing) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const start = src.indexOf('  const PRICING_PROVIDERS = [');
  const end = src.indexOf('  function formatHelperMoney(');
  assert.ok(start > 0 && end > start, 'frontend pricing block found');
  const context = { state: { pricing } };
  vm.createContext(context);
  vm.runInContext(
    src.slice(start, end) +
      '\nthis.__lookup = lookupOfficialCompanyNet;\nthis.__sync = null;\n' +
      'this.__extract = extractPlanCatalog;',
    context
  );
  return context;
}

test('Frontend pricing logic stays in sync with lib/pricing.js', () => {
  const pricing = livePricing();
  const front = loadFrontendPricing(pricing);
  const lib = require('../lib/pricing');
  assert.deepEqual(
    JSON.parse(JSON.stringify(front.__extract(pricing))),
    JSON.parse(JSON.stringify(lib.extractPlanCatalog(pricing)))
  );
  for (const [provider, detail, tier] of [
    ['Claude', 'Pro', 'Yes'],
    ['ChatGPT', 'Pro 200', 'No'],
    ['ChatGPT', 'Plus', 'Yes'],
    ['Gemini', 'Pro', 'No'],
    ['Grok', 'Ultra', 'Yes'],
  ]) {
    assert.deepEqual(
      JSON.parse(JSON.stringify(front.__lookup(provider, detail, tier))),
      JSON.parse(JSON.stringify(lib.lookupOfficialCompanyNet(pricing, provider, detail, tier))),
      `${provider} ${detail} ${tier}`
    );
  }
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(appSrc, /lookupOfficialCompanyNet\(values\.plan, values\.planDetail, values\.warrantyTier\)/);
});

test('Switching to an unpriced provider/plan clears stale auto-filled company received, keeping manual edits', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const start = src.indexOf('  function syncCompanyReceivedField(');
  const end = src.indexOf('  function syncPaymentScreenshotRequirement(');
  assert.ok(start > 0 && end > start);
  const block = src.slice(start, end);

  function run({ plan, planDetail, warrantyTier = 'No', value, manual }) {
    const input = { value, disabled: false, placeholder: '' };
    const elements = { 'register-form': {}, 'reg-companyReceivedAmount': input };
    const state = {
      pricing: livePricing(),
      companyReceivedManualOverride: manual,
      applyingAutoCompanyReceived: false,
    };
    const context = {
      state,
      $: (id) => elements[id] || null,
      readFormValues: () => ({ paid: '是', plan, planDetail, warrantyTier, price: '', currency: 'CNY' }),
      formatPrice: (n) => String(n),
      formatHelperMoney: (n) => String(n),
    };
    vm.createContext(context);
    const pricingStart = src.indexOf('  const PRICING_PROVIDERS = [');
    vm.runInContext(
      src.slice(pricingStart, src.indexOf('  function formatHelperMoney(')) +
        '\n' +
        block +
        '\nsyncCompanyReceivedField();',
      context
    );
    return input.value;
  }

  assert.equal(run({ plan: 'Claude', planDetail: 'Pro', value: '', manual: false }), '219');
  assert.equal(run({ plan: 'ChatGPT', planDetail: 'Pro 100', value: '219', manual: false }), '1029');
  // Claude Pro -> Gemini Pro: stale 219 must be cleared
  assert.equal(run({ plan: 'Gemini', planDetail: 'Pro', value: '219', manual: false }), '');
  assert.equal(run({ plan: 'Grok', planDetail: 'Ultra', value: '3849', manual: false }), '');
  // Manual override is preserved even when the new plan has no price
  assert.equal(run({ plan: 'Gemini', planDetail: 'Pro', value: '500', manual: true }), '500');
  // Manual override is preserved when the new plan has a price
  assert.equal(run({ plan: 'Claude', planDetail: 'Max', value: '500', manual: true }), '500');
});

test('Transactions column N (Provider) round-trips and legacy 13-column rows stay readable', () => {
  assert.equal(TRANSACTION_HEADERS.length, 14);
  assert.equal(TRANSACTION_HEADERS[13], 'Provider');
  const tx = {
    id: 'TX-P1',
    orderId: 'GS-1',
    accountId: 'C0001',
    deliveryEmail: 'shared@example.com',
    type: 'Renewal',
    plan: 'Pro 100',
    amount: 1029,
    currency: 'CNY',
    transactionDate: '2026-12-30',
    screenshotUrl: '',
    notes: '',
    operator: 'sir1',
    createdAt: '2026-12-30T00:00:00.000Z',
    provider: 'ChatGPT',
  };
  const row = transactionToRow(tx);
  assert.equal(row.length, 14);
  assert.equal(row[13], 'ChatGPT');
  assert.equal(rowToTransaction(row).provider, 'ChatGPT');

  const legacy = rowToTransaction(row.slice(0, 13));
  assert.equal(legacy.provider, '');
  assert.equal(legacy.id, 'TX-P1');
  assert.equal(legacy.plan, 'Pro 100');
});

test('New transactions inherit Provider from the linked order 购买方案', () => {
  const record = {
    id: 'GS-NEW',
    paid: '是',
    plan: 'ChatGPT',
    planDetail: 'Plus',
    price: 199,
    deliveryEmail: 'shared@example.com',
    startDate: '01/12/2026',
  };
  assert.equal(buildInitialTransactionFromRecord(record).provider, 'ChatGPT');
  assert.equal(buildBaselineInitial(record).provider, 'ChatGPT');
  const source = { id: 'GS-OLD', plan: 'Claude', planDetail: 'Pro', deliveryEmail: 'shared@example.com' };
  assert.equal(
    buildOffsetRefundTransaction({ sourceRecord: source, newRecord: record, offsetAmount: 100 }).provider,
    'Claude'
  );

  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.equal((serverSrc.match(/provider: record\.plan \|\| ''/g) || []).length, 3);
  const gs = fs.readFileSync(path.join(__dirname, '..', 'google-apps-script', 'Code.gs'), 'utf8');
  assert.match(gs, /provider: sourceRecord\.plan \|\| ''/);
  assert.match(gs, /provider: existing\.provider \|\| record\.plan \|\| ''/);
  assert.ok((gs.match(/provider: record\.plan \|\| ''/g) || []).length >= 4);
  assert.match(gs, /'Created At',\n\s*'Provider',/);
  const sheets = fs.readFileSync(path.join(__dirname, '..', 'lib', 'googleSheetsStore.js'), 'utf8');
  assert.doesNotMatch(sheets, /Transactions}'!A2:M`/);
  assert.match(sheets, /transactionsSheetName}'!A2:N`/);
});

test('New screenshot names include the Provider and legacy paths stay readable', () => {
  const name = buildScreenshotFileName({
    startDate: '09/12/2026',
    recordId: 'TX-9',
    ext: 'png',
    timestamp: 1,
    rand: 'abcd',
    kind: 'renewal',
    provider: 'ChatGPT',
    plan: 'Pro 100',
  });
  assert.equal(name, '2026-12-renewal-ChatGPT-Pro-100_TX-9_1_abcd.png');

  const orderPath = buildScreenshotRelativePath(
    { deliveryEmail: 'Shared@Example.com', plan: 'ChatGPT', planDetail: 'Plus', startDate: '09/12/2026' },
    { recordId: 'GS-2', ext: 'png', kind: 'initial' }
  );
  assert.match(orderPath, /^shared@example\.com\/2026-12-initial-ChatGPT-Plus_GS-2_\d+_[a-f0-9]+\.png$/);

  const txPath = buildScreenshotRelativePath(
    { deliveryEmail: 'shared@example.com', provider: 'Claude', plan: 'Max', startDate: '09/12/2026' },
    { recordId: 'TX-10', ext: 'jpg', kind: 'refund' }
  );
  assert.match(txPath, /^shared@example\.com\/2026-12-refund-Claude-Max_TX-10_\d+_[a-f0-9]+\.jpg$/);

  const noProvider = buildScreenshotRelativePath(
    { deliveryEmail: 'shared@example.com', plan: 'Max', startDate: '09/12/2026' },
    { recordId: 'GS-3', ext: 'png', kind: 'initial' }
  );
  assert.match(noProvider, /^shared@example\.com\/2026-12-initial-Max_GS-3_\d+_[a-f0-9]+\.png$/);

  // Legacy URLs (flat filename, and old buyer-email/plan folders) still resolve.
  for (const legacy of [
    '/uploads/screenshots/2026-12_GS-1_1_abcd.png',
    '/uploads/screenshots/shared%40example.com/2026-12-initial-Max_GS-1_1_abcd.png',
    '/uploads/screenshots/shot%40example.com/Claude%20-%20Pro/2026-12_GS-1_1_abcd.png',
  ]) {
    assert.ok(screenshotRelativePathFromUrl(legacy), legacy);
  }
  assert.equal(isSafeScreenshotRelativePath('shared@example.com/2026-12-initial-ChatGPT-Plus_GS-2_1_abcd.png'), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodsir-provider-shots-'));
  try {
    const store = new LocalScreenshotStore(dir);
    const legacyDir = path.join(dir, 'shared@example.com');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, '2026-12-initial-Max_GS-1_1_abcd.png'), 'x');
    const url = store.save(
      {
        paymentScreenshotData: TINY_PNG_BASE64,
        deliveryEmail: 'shared@example.com',
        plan: 'Claude',
        planDetail: 'Max',
        startDate: '09/12/2026',
      },
      { recordId: 'GS-1', kind: 'initial' }
    );
    assert.match(url, /2026-12-initial-Claude-Max_GS-1_/);
    assert.ok(store.resolveFile('shared@example.com/2026-12-initial-Max_GS-1_1_abcd.png'));
    assert.ok(store.resolveFile(screenshotRelativePathFromUrl(url)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const gs = fs.readFileSync(path.join(__dirname, '..', 'google-apps-script', 'Code.gs'), 'utf8');
  assert.match(gs, /if \(providerToken\) monthPart \+= '-' \+ providerToken;/);
  assert.match(gs, /provider: \(record && record\.plan\) \|\| ''/);
});
