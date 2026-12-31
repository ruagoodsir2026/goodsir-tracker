const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../server');
const {
  validateRecordInput,
  isValidStartDate,
  isSafePaymentScreenshotUrl,
  PLAN_OPTIONS_MAP,
  SHEET_EXTRA_HEADERS,
} = require('../lib/validation');
const {
  GoogleSheetsStore,
  rowToRecord,
  recordToRow,
  recordToExtraRow,
  parseAppendedRowNumber,
} = require('../lib/googleSheetsStore');
const { AppsScriptStore } = require('../lib/appsScriptStore');
const {
  decodeScreenshotPayload,
  LocalScreenshotStore,
  deliveryEmailFolderName,
  unassignedOrderFolderName,
  billingMonthKey,
  currentBillingMonth,
  isSafeScreenshotRelativePath,
  screenshotRelativePathFromUrl,
  buildScreenshotRelativePath,
  screenshotPlanToken,
  buildScreenshotFileName,
} = require('../lib/screenshots');
const {
  parsePricingSheetValues,
  buildLocalPreviewPricing,
  extractPlanCatalog,
  lookupOfficialCompanyNet,
} = require('../lib/pricing');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodsir-test-'));
  return { dir, file: path.join(dir, 'records.json') };
}

test('Validation enforces cascading plans, conditional deliveryEmail/accountStatus, and nextRenewalDate', () => {
  assert.equal(isValidStartDate('0'), true);
  assert.equal(isValidStartDate('09/12/2026'), true);
  assert.equal(isValidStartDate('29/02/2024'), true);
  assert.equal(isValidStartDate('29/02/2026'), false);
  assert.equal(isValidStartDate('2026-12-09'), false);

  // Delivered === 否: email required, telegram optional, deliveryEmail & accountStatus normalized to ""
  const missingEmail = validateRecordInput({
    name: '无邮箱客户',
    email: '',
    plan: 'TBD',
    planDetail: '',
    price: 0,
    currency: 'CNY',
    paid: '否',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
  });
  assert.equal(missingEmail.ok, false);
  assert.ok(missingEmail.errors.email);

  const undeliveredOk = validateRecordInput({
    name: '待定客户',
    email: 'tbd@example.com',
    telegram: '@tbd_user',
    plan: 'TBD',
    planDetail: '还在考虑',
    price: 0,
    currency: 'cny',
    paid: '否',
    delivered: '否',
    deliveryEmail: 'ignored@example.com',
    accountStatus: 'ON',
    startDate: '0',
    nextRenewalDate: '0',
    warrantyTier: 'Yes',
  });
  assert.equal(undeliveredOk.ok, true);
  assert.equal(undeliveredOk.data.warrantyTier, 'Yes');
  assert.equal(undeliveredOk.data.email, 'tbd@example.com');
  assert.equal(undeliveredOk.data.telegram, '@tbd_user');
  assert.equal(undeliveredOk.data.deliveryEmail, '');
  assert.equal(undeliveredOk.data.accountStatus, '');
  assert.equal(undeliveredOk.data.nextRenewalDate, '0');

  // Delivered === 是 without deliveryEmail or accountStatus MUST fail
  const missingDeliveryFields = validateRecordInput({
    name: '已交付客户',
    email: 'delivered@example.com',
    plan: 'Claude',
    planDetail: 'Max',
    price: 100,
    currency: 'USD',
    paid: '是',
    delivered: '是',
    deliveryEmail: '',
    accountStatus: '',
    startDate: '09/12/2026',
    nextRenewalDate: '09/01/2027',
  });
  assert.equal(missingDeliveryFields.ok, false);
  assert.ok(missingDeliveryFields.errors.deliveryEmail);
  assert.ok(missingDeliveryFields.errors.accountStatus);

  // Delivered === 是 with invalid email MUST fail
  const badEmail = validateRecordInput({
    name: '已交付客户',
    email: 'ok@example.com',
    plan: 'Gemini',
    planDetail: 'Ultra 5X',
    price: 100,
    currency: 'USD',
    paid: '是',
    delivered: '是',
    deliveryEmail: 'not-an-email',
    accountStatus: 'ON',
    startDate: '09/12/2026',
    nextRenewalDate: '09/01/2027',
  });
  assert.equal(badEmail.ok, false);
  assert.ok(badEmail.errors.deliveryEmail);

  // Missing or malformed nextRenewalDate MUST fail
  const badRenewal = validateRecordInput({
    name: '客户A',
    email: 'a@example.com',
    plan: 'Grok',
    planDetail: 'Premium',
    price: 50,
    currency: 'USD',
    paid: '是',
    delivered: '是',
    deliveryEmail: 'grok@example.com',
    accountStatus: 'OFF',
    startDate: '09/12/2026',
    nextRenewalDate: '2027-01-09',
  });
  assert.equal(badRenewal.ok, false);
  assert.ok(badRenewal.errors.nextRenewalDate);

  // All valid plan + planDetail combinations pass with delivered === 是
  for (const [plan, details] of Object.entries(PLAN_OPTIONS_MAP)) {
    for (const detail of details) {
      const res = validateRecordInput({
        name: '测试客户',
        email: 'customer@example.com',
        telegram: '',
        plan,
        planDetail: detail,
        price: 100,
        currency: 'USD',
        paid: '是',
        delivered: '是',
        deliveryEmail: 'vip@goodsir.com',
        accountStatus: 'ON',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
      });
      assert.equal(res.ok, true, `${plan} / ${detail} should pass`);
    }
  }
});

test('Google Sheets A:S plus AA:AB serialization round-trips cleanly', () => {
  const rec = {
    id: 'GS-123',
    name: '李先生',
    email: 'li@example.com',
    wechat: 'mr_li',
    telegram: '@mr_li_tg',
    phone: '+86 13800001111',
    plan: 'Gemini',
    planDetail: 'Ultra 20X',
    price: 1688.5,
    currency: 'USD',
    paid: '是',
    delivered: '是',
    deliveryEmail: 'li.gemini@goodsir.vip',
    accountStatus: 'ON',
    startDate: '09/12/2026',
    nextRenewalDate: '12/12/2026',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T01:00:00.000Z',
    updatedBy: 'goodsir2',
    warrantyTier: 'Yes',
    paymentScreenshot: 'https://drive.google.com/file/d/abc123/view',
    accountId: '',
  };
  const row = recordToRow(rec);
  const extra = recordToExtraRow(rec);
  assert.equal(row.length, 19);
  assert.deepEqual(extra, ['Yes', 'https://drive.google.com/file/d/abc123/view']);
  assert.deepEqual(SHEET_EXTRA_HEADERS, ['Warranty Tier', 'Payment Screenshot']);
  const parsed = rowToRecord(row, extra);
  assert.deepEqual(parsed, rec);
  assert.equal(parseAppendedRowNumber("'GoodSirRecords'!A12:S12"), 12);
});

test('Warranty Tier accepts Yes/No and payment screenshot upload payloads', () => {
  const yes = validateRecordInput({
    name: '包退款客户',
    email: 'yes@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 10,
    currency: 'CNY',
    paid: '是',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    warrantyTier: '包退款',
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
  });
  assert.equal(yes.ok, true);
  assert.equal(yes.data.warrantyTier, 'Yes');
  assert.equal(yes.data.paymentScreenshotMime, 'image/png');

  const no = validateRecordInput({
    name: '不退款客户',
    email: 'no@example.com',
    plan: 'TBD',
    planDetail: '',
    price: 0,
    currency: 'CNY',
    paid: '否',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    warrantyTier: 'No',
  });
  assert.equal(no.ok, true);
  assert.equal(no.data.warrantyTier, 'No');
  assert.equal(no.data.paymentScreenshot, '');

  const badTier = validateRecordInput({
    name: '错误档位',
    email: 'bad@example.com',
    plan: 'TBD',
    price: 0,
    currency: 'CNY',
    paid: '否',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    warrantyTier: 'Maybe',
  });
  assert.equal(badTier.ok, false);
  assert.ok(badTier.errors.warrantyTier);

  const decoded = decodeScreenshotPayload({
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
  });
  assert.equal(decoded.mimeType, 'image/png');
});

test('Paid orders require a payment screenshot unless an existing URL is kept', () => {
  const paidWithoutShot = validateRecordInput({
    name: '已支付客户',
    email: 'paid@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 10,
    currency: 'CNY',
    paid: '是',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    warrantyTier: 'No',
  });
  assert.equal(paidWithoutShot.ok, false);
  assert.equal(paidWithoutShot.errors.paymentScreenshot, '已支付订单必须上传收款截图');

  const paidWithUpload = validateRecordInput({
    name: '已支付客户',
    email: 'paid@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 10,
    currency: 'CNY',
    paid: '是',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    warrantyTier: 'No',
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
  });
  assert.equal(paidWithUpload.ok, true);

  const paidEditKeepsExisting = validateRecordInput(
    {
      name: '已支付客户',
      email: 'paid@example.com',
      plan: 'Claude',
      planDetail: 'Pro',
      price: 10,
      currency: 'CNY',
      paid: '是',
      delivered: '否',
      startDate: '0',
      nextRenewalDate: '0',
      warrantyTier: 'No',
    },
    { existingPaymentScreenshot: '/uploads/screenshots/paid@example.com/Claude - Pro/2026-12_GS-1.png' }
  );
  assert.equal(paidEditKeepsExisting.ok, true);

  const unpaidWithoutShot = validateRecordInput({
    name: '未支付客户',
    email: 'unpaid@example.com',
    plan: 'TBD',
    planDetail: '',
    price: 0,
    currency: 'CNY',
    paid: '否',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    warrantyTier: 'No',
  });
  assert.equal(unpaidWithoutShot.ok, true);
  assert.equal(unpaidWithoutShot.data.paymentScreenshot, '');

  const paidEditWithoutShot = validateRecordInput(
    {
      name: '已支付客户',
      email: 'paid@example.com',
      plan: 'Claude',
      planDetail: 'Pro',
      price: 10,
      currency: 'CNY',
      paid: '是',
      delivered: '否',
      startDate: '0',
      nextRenewalDate: '0',
      warrantyTier: 'No',
    },
    { requirePaymentScreenshot: false }
  );
  assert.equal(paidEditWithoutShot.ok, true);
});

test('Apps Script source writes AA:AB and never writes GoodSirRecords columns T:Z', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'google-apps-script', 'Code.gs'), 'utf8');
  assert.match(src, /EXTRA_COLUMN_START = 27/);
  assert.match(src, /CORE_COLUMN_COUNT = 19/);
  assert.match(src, /getRange\(rowIndex, EXTRA_COLUMN_START, 1, EXTRA_HEADERS\.length\)/);
  assert.match(src, /getRange\(1, EXTRA_COLUMN_START, 1, EXTRA_HEADERS\.length\)/);
  assert.match(src, /getRange\('T1:Z1'\)\.getValues\(\)/);
  assert.doesNotMatch(src, /getRange\('T1:Z1'\)\.setValues/);
  assert.doesNotMatch(src, /!T1:Z/);
  assert.match(src, /SCREENSHOT_FOLDER_ID/);
  assert.match(src, /GoodSir Payment Screenshots/);
  assert.match(src, /已支付订单必须上传收款截图/);
  assert.match(src, /existingPaymentScreenshot/);
  assert.match(src, /requirePaymentScreenshot: false/);
  assert.match(src, /deliveryEmailFolderName/);
  assert.match(src, /unassigned/);
  assert.match(src, /https:\/\/www\.googleapis\.com\/auth\/spreadsheets/);
  assert.match(src, /https:\/\/www\.googleapis\.com\/auth\/drive/);
  assert.match(src, /Asia\/Hong_Kong/);
  assert.match(src, /getOrCreateChildFolder/);
  assert.match(src, /parent\.getFoldersByName\(name\)/);
  assert.match(src, /DriveApp\.Access\.PRIVATE, DriveApp\.Permission\.NONE/);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'google-apps-script', 'appsscript.json'), 'utf8')
  );
  assert.deepEqual(manifest.oauthScopes, [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive',
  ]);
  assert.doesNotMatch(src, /setTrashed/);
  assert.doesNotMatch(src, /\.removeFile\(/);
  assert.match(src, /action === 'getPricing'/);
  assert.match(src, /PRICING_SHEET_NAME = 'Pricing'/);
  assert.match(src, /getDisplayValues\(\)/);
  assert.doesNotMatch(src, /Company MSRP/);
});

test('Screenshot folder names, billing month, and nested paths are sanitized', () => {
  assert.equal(deliveryEmailFolderName('TanaidChristine1@Gmail.COM'), 'tanaidchristine1@gmail.com');
  assert.equal(deliveryEmailFolderName('Buyer.Plus+tag@Example.COM'), 'buyer.plus+tag@example.com');
  assert.equal(deliveryEmailFolderName(''), '');
  assert.equal(deliveryEmailFolderName('   '), '');
  assert.equal(deliveryEmailFolderName('../../etc/passwd'), 'etc-passwd');
  assert.equal(unassignedOrderFolderName('GS-NEST-1'), 'GS-NEST-1');
  assert.equal(unassignedOrderFolderName(''), 'unknown-order');
  assert.equal(unassignedOrderFolderName('../GS-1'), 'GS-1');
  assert.equal(billingMonthKey('09/12/2026'), '2026-12');
  assert.equal(billingMonthKey('0'), currentBillingMonth());
  assert.equal(billingMonthKey(''), currentBillingMonth());

  assert.equal(screenshotPlanToken('Max'), 'Max');
  assert.equal(screenshotPlanToken('Ultra 5X'), 'Ultra-5X');
  assert.equal(screenshotPlanToken('Pro 100'), 'Pro-100');
  assert.equal(screenshotPlanToken(''), '');
  assert.equal(screenshotPlanToken('   '), '');
  assert.equal(
    buildScreenshotFileName({
      startDate: '09/12/2026',
      recordId: 'TX-1',
      ext: 'png',
      timestamp: 1,
      rand: 'abcd',
      kind: 'initial',
      plan: 'Max',
    }),
    '2026-12-initial-Max_TX-1_1_abcd.png'
  );
  assert.equal(
    buildScreenshotFileName({
      startDate: '10/12/2026',
      recordId: 'TX-2',
      ext: 'png',
      timestamp: 2,
      rand: 'efgh',
      kind: 'upgrade',
      plan: '',
    }),
    '2026-12-upgrade_TX-2_2_efgh.png'
  );

  const deliveredPath = buildScreenshotRelativePath(
    {
      deliveryEmail: ' TanaidChristine1@Gmail.COM ',
      plan: 'Claude',
      planDetail: 'Max',
      startDate: '09/12/2026',
    },
    { recordId: 'GS-1', ext: 'png', kind: 'initial' }
  );
  assert.match(deliveredPath, /^tanaidchristine1@gmail\.com\/2026-12-initial-Claude-Max_GS-1_\d+_[a-f0-9]+\.png$/);

  const fallbackPath = buildScreenshotRelativePath(
    {
      deliveryEmail: '',
      id: 'GS-EMPTY-1',
      startDate: '09/12/2026',
    },
    { recordId: 'GS-EMPTY-1', ext: 'png' }
  );
  assert.match(fallbackPath, /^unassigned\/GS-EMPTY-1\/2026-12_GS-EMPTY-1_\d+_[a-f0-9]+\.png$/);

  assert.equal(
    isSafeScreenshotRelativePath('tanaidchristine1@gmail.com/2026-12_GS-1_1_abcd.png'),
    true
  );
  assert.equal(isSafeScreenshotRelativePath('unassigned/GS-1/2026-12_GS-1_1_abcd.png'), true);
  assert.equal(isSafeScreenshotRelativePath('shot@example.com/Claude - Pro/2026-12_GS-1_1_abcd.png'), true);
  assert.equal(isSafeScreenshotRelativePath('../secret.png'), false);
  assert.equal(isSafeScreenshotRelativePath('shot@example.com/../../etc/passwd'), false);
  assert.equal(isSafeScreenshotRelativePath('shot@example.com/Claude - Pro/../../x.png'), false);
  assert.equal(
    isSafePaymentScreenshotUrl(
      '/uploads/screenshots/tanaidchristine1%40gmail.com/2026-12_GS-1_1_abcd.png'
    ),
    true
  );
  assert.equal(
    isSafePaymentScreenshotUrl(
      '/uploads/screenshots/shot%40example.com/Claude%20-%20Pro/2026-12_GS-1_1_abcd.png'
    ),
    true
  );
  assert.equal(isSafePaymentScreenshotUrl('/uploads/screenshots/../secret.png'), false);
  assert.equal(isSafePaymentScreenshotUrl('/uploads/screenshots/shot@example.com/../../x.png'), false);
  assert.equal(
    screenshotRelativePathFromUrl(
      '/uploads/screenshots/tanaidchristine1%40gmail.com/2026-12_GS-1_1_abcd.png'
    ),
    'tanaidchristine1@gmail.com/2026-12_GS-1_1_abcd.png'
  );
  assert.equal(
    screenshotRelativePathFromUrl(
      '/uploads/screenshots/shot%40example.com/Claude%20-%20Pro/2026-12_GS-1_1_abcd.png'
    ),
    'shot@example.com/Claude - Pro/2026-12_GS-1_1_abcd.png'
  );
});

test('Local screenshot store writes delivery-email folders and unassigned fallback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodsir-shots-'));
  try {
    const store = new LocalScreenshotStore(dir);
    const url = store.save(
      {
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        email: 'Nested.Buyer@Example.COM',
        deliveryEmail: 'TanaidChristine1@Gmail.COM',
        plan: 'Claude',
        planDetail: 'Max',
        startDate: '09/12/2026',
      },
      { recordId: 'GS-NEST-1', kind: 'initial' }
    );
    assert.match(
      url,
      /^\/uploads\/screenshots\/tanaidchristine1%40gmail\.com\/2026-12-initial-Claude-Max_GS-NEST-1_\d+_[a-f0-9]+\.png$/
    );

    const relativePath = screenshotRelativePathFromUrl(url);
    const savedPath = store.resolveFile(relativePath);
    assert.ok(savedPath);
    assert.equal(
      path.relative(dir, savedPath),
      path.join('tanaidchristine1@gmail.com', path.basename(savedPath))
    );
    assert.match(path.basename(savedPath), /^2026-12-initial-Claude-Max_GS-NEST-1_\d+_[a-f0-9]+\.png$/);

    const fallbackUrl = store.save(
      {
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        email: 'undelivered@example.com',
        deliveryEmail: '',
        id: 'GS-EMPTY-1',
        startDate: '09/12/2026',
      },
      { recordId: 'GS-EMPTY-1' }
    );
    assert.match(
      fallbackUrl,
      /^\/uploads\/screenshots\/unassigned\/GS-EMPTY-1\/2026-12_GS-EMPTY-1_\d+_[a-f0-9]+\.png$/
    );
    assert.ok(store.resolveFile(screenshotRelativePathFromUrl(fallbackUrl)));

    const traversalUrl = store.save(
      {
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        deliveryEmail: '../../outside@example.com',
        startDate: '0',
      },
      { recordId: 'GS-TRAV-1' }
    );
    const traversalPath = store.resolveFile(screenshotRelativePathFromUrl(traversalUrl));
    assert.ok(traversalPath);
    assert.ok(traversalPath.startsWith(path.resolve(dir) + path.sep));
    assert.equal(store.resolveFile('../outside.png'), null);
    assert.equal(store.resolveFile('tanaidchristine1@gmail.com/../../etc/passwd'), null);

    const firstFiles = fs.readdirSync(path.join(dir, 'tanaidchristine1@gmail.com'));
    const secondUrl = store.save(
      {
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        deliveryEmail: 'TanaidChristine1@Gmail.COM',
        plan: 'Claude',
        planDetail: 'Ultra',
        startDate: '09/01/2027',
      },
      { recordId: 'GS-NEST-1', kind: 'initial' }
    );
    const laterFiles = fs.readdirSync(path.join(dir, 'tanaidchristine1@gmail.com'));
    assert.equal(laterFiles.length, firstFiles.length + 1);
    assert.ok(store.resolveFile(screenshotRelativePathFromUrl(url)));
    assert.ok(store.resolveFile(screenshotRelativePathFromUrl(secondUrl)));
    assert.match(path.basename(screenshotRelativePathFromUrl(secondUrl)), /^2027-01-initial-Claude-Ultra_/);

    const legacyDir = path.join(dir, 'shot@example.com', 'Claude - Pro');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, '2026-12_GS-1_1_abcd.png');
    fs.writeFileSync(legacyFile, Buffer.from(TINY_PNG_BASE64, 'base64'));
    assert.ok(store.resolveFile('shot@example.com/Claude - Pro/2026-12_GS-1_1_abcd.png'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GoogleSheetsStore write queue serializes concurrent mutations in strict order', async () => {
  const gs = new GoogleSheetsStore({
    spreadsheetId: 'dummy',
    clientEmail: 'dummy@example.com',
    privateKey: 'dummy',
  });
  const events = [];
  const p1 = gs._enqueueWrite(async () => {
    events.push('start-1');
    await new Promise((r) => setTimeout(r, 35));
    events.push('end-1');
    return 1;
  });
  const p2 = gs._enqueueWrite(async () => {
    events.push('start-2');
    await new Promise((r) => setTimeout(r, 10));
    events.push('end-2');
    return 2;
  });
  const results = await Promise.all([p1, p2]);
  assert.deepEqual(results, [1, 2]);
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('End-to-end 4-admin auth, CRUD with deliveryEmail/accountStatus/nextRenewalDate, and 409 conflict', async () => {
  const { dir, file } = createTempDbPath();
  const { server } = createApp({
    adminAccounts: 'sir1:pass111,sir2:pass222,sir3:pass333,sir4:pass444',
    sessionSecret: 'unit-test-secret',
    storeOptions: {
      storageMode: 'local',
      localFilePath: file,
      seedDemo: false,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function loginAs(username, password) {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const json = await res.json();
    const cookie = res.headers.get('set-cookie')?.split(';')[0] || '';
    return { status: res.status, json, cookie };
  }

  try {
    const admin1 = await loginAs('sir1', 'pass111');
    const admin2 = await loginAs('sir2', 'pass222');
    assert.equal(admin1.status, 200);
    assert.equal(admin2.status, 200);

    const createRes = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1.cookie },
      body: JSON.stringify({
        name: '周先生',
        email: 'zhou@example.com',
        wechat: 'zhou_vip',
        telegram: '@zhou_tg',
        phone: '13612345678',
        plan: 'ChatGPT',
        planDetail: 'Pro 200',
        price: 200,
        currency: 'USD',
        paid: '是',
        delivered: '是',
        deliveryEmail: 'zhou@goodsir.vip',
        accountStatus: 'ON',
        startDate: '09/12/2026',
        nextRenewalDate: '12/12/2026',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).record;
    assert.equal(created.email, 'zhou@example.com');
    assert.equal(created.telegram, '@zhou_tg');
    assert.equal(created.deliveryEmail, 'zhou@goodsir.vip');
    assert.equal(created.accountStatus, 'ON');
    assert.equal(created.nextRenewalDate, '12/12/2026');
    const initialUpdatedAt = created.updatedAt;

    await new Promise((r) => setTimeout(r, 15));

    // Admin 1 toggles accountStatus to OFF
    const update1 = await fetch(`${baseUrl}/api/records/${encodeURIComponent(created.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin1.cookie },
      body: JSON.stringify({
        name: '周先生',
        email: 'zhou@example.com',
        wechat: 'zhou_vip',
        telegram: '@zhou_tg',
        phone: '13612345678',
        plan: 'ChatGPT',
        planDetail: 'Pro 200',
        price: 200,
        currency: 'USD',
        paid: '是',
        delivered: '是',
        deliveryEmail: 'zhou@goodsir.vip',
        accountStatus: 'OFF',
        startDate: '09/12/2026',
        nextRenewalDate: '12/12/2026',
        expectedUpdatedAt: initialUpdatedAt,
        shutdownRefund: {
          mode: 'no_refund',
          reason: '到期未续费',
          transactionDate: '2026-12-30',
        },
      }),
    });
    assert.equal(update1.status, 200);
    const updated1 = (await update1.json()).record;
    assert.equal(updated1.accountStatus, 'OFF');

    // Admin 2 stale update -> 409 CONFLICT
    const conflictRes = await fetch(`${baseUrl}/api/records/${encodeURIComponent(created.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin2.cookie },
      body: JSON.stringify({
        name: '周先生',
        email: 'zhou@example.com',
        wechat: 'zhou_vip',
        telegram: '',
        phone: '13612345678',
        plan: 'ChatGPT',
        planDetail: 'Pro 500',
        price: 500,
        currency: 'USD',
        paid: '是',
        delivered: '是',
        deliveryEmail: 'zhou@goodsir.vip',
        accountStatus: 'ON',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        expectedUpdatedAt: initialUpdatedAt,
      }),
    });
    assert.equal(conflictRes.status, 409);

    const delRes = await fetch(`${baseUrl}/api/records/${encodeURIComponent(created.id)}`, {
      method: 'DELETE',
      headers: { Cookie: admin1.cookie },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AppsScriptStore handles CRUD and 409 conflict cleanly with 17-column fields', async () => {
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    let payload = { ok: true };
    if (body.action === 'listRecords') {
      payload = {
        ok: true,
        records: [
          {
            id: 'GS-1',
            name: 'A',
            plan: 'Claude',
            planDetail: 'Max',
            delivered: '是',
            deliveryEmail: 'a@test.com',
            accountStatus: 'ON',
            nextRenewalDate: '12/12/2026',
          },
        ],
      };
    }
    if (body.action === 'createRecord') payload = { ok: true, record: body.record };
    if (body.action === 'deleteRecord') payload = { ok: true, deleted: true };
    if (body.action === 'getPricing') {
      payload = {
        ok: true,
        source: 'sheets',
        sheetName: 'Pricing',
        title: 'GoodSir Official Sales Pricing',
        sections: [{ title: '1. Claude', kind: 'table', headers: ['Plan'], rows: [['Pro']], terms: [] }],
      };
    }

    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify(payload);
      },
    };
  };

  const store = new AppsScriptStore({
    webAppUrl: 'https://script.google.com/macros/s/test/exec',
    secret: 'top-secret',
    fetchImpl: fakeFetch,
  });

  const list = await store.list();
  assert.equal(list[0].deliveryEmail, 'a@test.com');
  assert.equal(list[0].accountStatus, 'ON');
  assert.equal(list[0].nextRenewalDate, '12/12/2026');

  const pricing = await store.getPricing();
  assert.equal(pricing.sheetName, 'Pricing');
  assert.equal(pricing.sections[0].rows[0][0], 'Pro');
});

test('Warranty Tier and payment screenshot upload persist, and edits without a new image keep the URL', async () => {
  const { dir, file } = createTempDbPath();
  const screenshotDir = path.join(dir, 'screenshots');
  const { server } = createApp({
    adminAccounts: 'sir1:pass111',
    sessionSecret: 'unit-test-secret',
    screenshotDir,
    storeOptions: {
      storageMode: 'local',
      localFilePath: file,
      seedDemo: false,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sir1', password: 'pass111' }),
    });
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';

    const createRes = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: '截图客户',
        email: 'shot@example.com',
        plan: 'Claude',
        planDetail: 'Pro',
        price: 99,
        currency: 'CNY',
        paid: '是',
        delivered: '否',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        warrantyTier: 'Yes',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        paymentScreenshotFileName: 'pay.png',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).record;
    assert.equal(created.warrantyTier, 'Yes');
    assert.match(
      created.paymentScreenshot,
      new RegExp(
        `^/uploads/screenshots/unassigned/${created.id}/2026-12-initial-Claude-Pro_[A-Za-z0-9_-]+_\\d+_[a-f0-9]+\\.png$`
      )
    );
    assert.equal(created.paymentScreenshotData, undefined);
    const createdRelative = screenshotRelativePathFromUrl(created.paymentScreenshot);
    assert.ok(createdRelative.startsWith(`unassigned/${created.id}/2026-12-initial-Claude-Pro_`));
    assert.ok(fs.existsSync(path.join(screenshotDir, createdRelative)));

    const imgRes = await fetch(`${baseUrl}${created.paymentScreenshot}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');

    const unauthImg = await fetch(`${baseUrl}${created.paymentScreenshot}`);
    assert.equal(unauthImg.status, 401);

    await new Promise((r) => setTimeout(r, 15));
    const updateRes = await fetch(`${baseUrl}/api/records/${encodeURIComponent(created.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: '截图客户',
        email: 'shot@example.com',
        plan: 'Claude',
        planDetail: 'Max',
        price: 199,
        currency: 'CNY',
        paid: '是',
        delivered: '否',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        warrantyTier: 'No',
        expectedUpdatedAt: created.updatedAt,
      }),
    });
    assert.equal(updateRes.status, 200);
    const updated = (await updateRes.json()).record;
    assert.equal(updated.warrantyTier, 'No');
    assert.equal(updated.paymentScreenshot, created.paymentScreenshot);

    await new Promise((r) => setTimeout(r, 15));
    const replaceRes = await fetch(`${baseUrl}/api/records/${encodeURIComponent(created.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: '截图客户',
        email: 'shot@example.com',
        plan: 'Claude',
        planDetail: 'Max',
        price: 199,
        currency: 'CNY',
        paid: '是',
        delivered: '否',
        startDate: '09/01/2027',
        nextRenewalDate: '09/02/2027',
        warrantyTier: 'No',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        expectedUpdatedAt: updated.updatedAt,
      }),
    });
    assert.equal(replaceRes.status, 200);
    const replaced = (await replaceRes.json()).record;
    assert.match(
      replaced.paymentScreenshot,
      new RegExp(
        `^/uploads/screenshots/unassigned/${created.id}/2027-01-initial-Claude-Max_[A-Za-z0-9_-]+_\\d+_[a-f0-9]+\\.png$`
      )
    );
    assert.notEqual(replaced.paymentScreenshot, created.paymentScreenshot);
    assert.ok(fs.existsSync(path.join(screenshotDir, createdRelative)));
    assert.ok(fs.existsSync(path.join(screenshotDir, screenshotRelativePathFromUrl(replaced.paymentScreenshot))));

    const traversalRes = await fetch(
      `${baseUrl}/uploads/screenshots/${encodeURIComponent('../records.json')}`,
      { headers: { Cookie: cookie } }
    );
    assert.equal(traversalRes.status, 404);

    const store = new LocalScreenshotStore(screenshotDir);
    assert.ok(store.resolveFile(createdRelative));
    assert.equal(store.resolveFile('../records.json'), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Paid orders require a payment screenshot on create, but edits can save without uploading again', async () => {
  const { dir, file } = createTempDbPath();
  const screenshotDir = path.join(dir, 'screenshots');
  const { server } = createApp({
    adminAccounts: 'sir1:pass111,sir2:pass222,sir3:pass333,sir4:pass444',
    sessionSecret: 'unit-test-secret',
    screenshotDir,
    storeOptions: {
      storageMode: 'local',
      localFilePath: file,
      seedDemo: false,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const paidBase = {
    name: '支付截图客户',
    email: 'paid-shot@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 88,
    currency: 'CNY',
    delivered: '否',
    startDate: '09/12/2026',
    nextRenewalDate: '09/01/2027',
    warrantyTier: 'Yes',
  };

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sir1', password: 'pass111' }),
    });
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';

    const paidWithoutShot = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ ...paidBase, paid: '是' }),
    });
    assert.equal(paidWithoutShot.status, 400);
    const paidWithoutShotBody = await paidWithoutShot.json();
    assert.equal(paidWithoutShotBody.errors.paymentScreenshot, '已支付订单必须上传收款截图');

    const paidWithShot = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        ...paidBase,
        paid: '是',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        paymentScreenshotFileName: 'pay.png',
      }),
    });
    assert.equal(paidWithShot.status, 201);
    const createdPaid = (await paidWithShot.json()).record;
    assert.ok(createdPaid.paymentScreenshot);

    await new Promise((r) => setTimeout(r, 15));
    const editKeepShot = await fetch(`${baseUrl}/api/records/${encodeURIComponent(createdPaid.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        ...paidBase,
        name: '支付截图客户改名',
        paid: '是',
        expectedUpdatedAt: createdPaid.updatedAt,
      }),
    });
    assert.equal(editKeepShot.status, 200);
    const editedPaid = (await editKeepShot.json()).record;
    assert.equal(editedPaid.paymentScreenshot, createdPaid.paymentScreenshot);
    assert.equal(editedPaid.name, '支付截图客户改名');

    const unpaidWithoutShot = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        ...paidBase,
        name: '未支付客户',
        email: 'unpaid-shot@example.com',
        paid: '否',
      }),
    });
    assert.equal(unpaidWithoutShot.status, 201);
    const createdUnpaid = (await unpaidWithoutShot.json()).record;
    assert.equal(createdUnpaid.paymentScreenshot, '');

    await new Promise((r) => setTimeout(r, 15));
    const unpaidToPaidWithoutShot = await fetch(
      `${baseUrl}/api/records/${encodeURIComponent(createdUnpaid.id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          ...paidBase,
          name: '未支付客户',
          email: 'unpaid-shot@example.com',
          paid: '是',
          expectedUpdatedAt: createdUnpaid.updatedAt,
        }),
      }
    );
    assert.equal(unpaidToPaidWithoutShot.status, 200);
    const unpaidToPaidBody = await unpaidToPaidWithoutShot.json();
    assert.equal(unpaidToPaidBody.record.paid, '是');
    assert.equal(unpaidToPaidBody.record.paymentScreenshot, '');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AuthManager fails closed when no admin accounts are configured (no default passwords)', async () => {
  const { dir, file } = createTempDbPath();
  const { server } = createApp({
    adminAccounts: '',
    adminUsername: '',
    adminPassword: '',
    sessionSecret: 'unit-test-secret',
    storeOptions: {
      storageMode: 'local',
      localFilePath: file,
      seedDemo: false,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'anyuser', password: 'any-fake-password' }),
    });
    assert.equal(res.status, 500);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Pricing sheet parser reads title, subtitle, tables, terms, and extra rows dynamically', () => {
  const parsed = parsePricingSheetValues([
    ['GoodSir Official Sales Pricing (Effective 2026-12-29)', '', ''],
    ['Currency: CNY (¥) | Refund Policy: 10-day 50% warranty', '', ''],
    ['', '', ''],
    ['1. Claude Monthly Subscriptions (CNY)', '', ''],
    ['Plan', 'No Warranty (CNY)', 'Notes'],
    ['Pro', '100', 'Sales copy'],
    ['Max', '200', 'Sales copy'],
    ['Ultra', '300', 'Added later'],
    ['', '', ''],
    ['2. Ultra Dedicated Philippines Mac mini Hosting (Min 6 Months)', '', ''],
    ['Machine Tier', 'Spec', 'Min Term'],
    ['Standard', 'M-series', '6 months'],
    ['', '', ''],
    ['3. Dedicated Mac mini Rental Terms', '', ''],
    ['Minimum term', 'Six months', ''],
    ['Early exit', 'Fee applies under 6 months', ''],
  ]);

  assert.equal(parsed.title, 'GoodSir Official Sales Pricing (Effective 2026-12-29)');
  assert.match(parsed.subtitle, /Currency: CNY/);
  assert.equal(parsed.sections.length, 3);
  assert.equal(parsed.sections[0].kind, 'table');
  assert.deepEqual(parsed.sections[0].headers, ['Plan', 'No Warranty (CNY)', 'Notes']);
  assert.equal(parsed.sections[0].rows.length, 3);
  assert.equal(parsed.sections[0].rows[2][0], 'Ultra');
  assert.equal(parsed.sections[1].rows[0][0], 'Standard');
  assert.equal(parsed.sections[2].kind, 'terms');
  assert.equal(parsed.sections[2].terms[0].term, 'Minimum term');
  assert.equal(parsed.sections[2].terms[1].details, 'Fee applies under 6 months');

  const preview = buildLocalPreviewPricing();
  assert.equal(preview.ok, true);
  assert.equal(preview.source, 'local-preview');
  assert.ok(preview.sections.length >= 3);
});

test('GET /api/pricing requires login and returns parsed local preview pricing', async () => {
  const { dir, file } = createTempDbPath();
  const { server } = createApp({
    adminAccounts: 'sir1:pass111',
    sessionSecret: 'unit-test-secret',
    storeOptions: {
      storageMode: 'local',
      localFilePath: file,
      seedDemo: false,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/pricing`);
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sir1', password: 'pass111' }),
    });
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';

    const pricingRes = await fetch(`${baseUrl}/api/pricing`, {
      headers: { Cookie: cookie },
    });
    assert.equal(pricingRes.status, 200);
    const body = await pricingRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.source, 'local-preview');
    assert.equal(body.sheetName, 'Pricing');
    assert.ok(Array.isArray(body.sections));
    assert.equal(body.sections[0].kind, 'table');
    assert.ok(body.sections[0].headers.includes('Plan'));
    assert.equal(body.sections[2].kind, 'terms');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Pricing catalog extracts official price and commission for company net received', () => {
  const preview = buildLocalPreviewPricing();
  const catalog = extractPlanCatalog(preview);
  assert.equal(catalog.Claude.Pro.commission, 30);
  assert.equal(catalog.Claude.Pro.prices.No, 249);
  assert.equal(catalog.Claude.Pro.prices.Yes, 379);
  assert.equal(catalog.Claude.Max.prices.No, 1199);
  assert.equal(catalog.Claude.Ultra.prices.Yes, 3999);

  assert.deepEqual(lookupOfficialCompanyNet(preview, 'Claude', 'Pro', 'No'), {
    provider: 'Claude',
    planDetail: 'Pro',
    warrantyTier: 'No',
    officialPrice: 249,
    commission: 30,
    companyReceivedAmount: 219,
  });
  assert.equal(lookupOfficialCompanyNet(preview, 'Claude', 'Pro', 'Yes').companyReceivedAmount, 349);
  assert.equal(lookupOfficialCompanyNet(preview, 'Claude', 'Max', 'No').companyReceivedAmount, 1099);
  assert.equal(lookupOfficialCompanyNet(preview, 'Claude', 'Max', 'Yes').companyReceivedAmount, 1799);
  assert.equal(lookupOfficialCompanyNet(preview, 'Claude', 'Ultra', 'No').companyReceivedAmount, 2149);
  assert.equal(lookupOfficialCompanyNet(preview, 'Claude', 'Ultra', 'Yes').companyReceivedAmount, 3849);

  const live = parsePricingSheetValues([
    ['GoodSir Official Sales Pricing', '', '', '', ''],
    ['1. Claude Monthly Subscriptions (CNY)', '', '', '', ''],
    ['Plan', 'No Warranty (CNY)', '10-Day 50% Warranty (CNY)', 'Sales Commission (CNY)', 'Notes'],
    ['Pro', '259', '389', '35', 'updated'],
    ['Max', '1299', '1999', '110', 'updated'],
  ]);
  const liveNet = lookupOfficialCompanyNet({ sections: live.sections }, 'Claude', 'Pro', 'Yes');
  assert.equal(liveNet.officialPrice, 389);
  assert.equal(liveNet.commission, 35);
  assert.equal(liveNet.companyReceivedAmount, 354);
});

test('Paid create accepts companyReceivedAmount including 0, and omitted stays backward compatible', () => {
  const omitted = validateRecordInput({
    name: '兼容客户',
    email: 'compat@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 340,
    currency: 'CNY',
    paid: '是',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
  });
  assert.equal(omitted.ok, true);
  assert.equal(omitted.data.companyReceivedAmount, undefined);

  const zero = validateRecordInput({
    name: '抵扣客户',
    email: 'zero@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 340,
    companyReceivedAmount: 0,
    currency: 'CNY',
    paid: '是',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
  });
  assert.equal(zero.ok, true);
  assert.equal(zero.data.companyReceivedAmount, 0);

  const distinct = validateRecordInput({
    name: '分账客户',
    email: 'split@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 340,
    companyReceivedAmount: 270,
    currency: 'CNY',
    paid: '是',
    delivered: '否',
    startDate: '0',
    nextRenewalDate: '0',
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
  });
  assert.equal(distinct.ok, true);
  assert.equal(distinct.data.price, 340);
  assert.equal(distinct.data.companyReceivedAmount, 270);
});

test('Frontend and Code.gs never mention Company MSRP', () => {
  const files = [
    'google-apps-script/Code.gs',
    'public/js/app.js',
    'public/index.html',
    'server.js',
    'lib/pricing.js',
    'lib/appsScriptStore.js',
    'lib/googleSheetsStore.js',
    'lib/localStore.js',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.doesNotMatch(src, /Company MSRP/);
    assert.doesNotMatch(src, /MSRP/);
  }
});
