const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../server');
const {
  TRANSACTION_HEADERS,
  validateTransactionInput,
  computeOrderTotals,
  buildOrderTimeline,
  hasInitialTransaction,
  transactionToRow,
  rowToTransaction,
  applyParentSyncPatch,
  validateParentSyncAgainstOrder,
  parseScreenshotUrls,
  serializeScreenshotUrls,
  resolveInitialCompanyAmount,
} = require('../lib/transactions');
const { buildScreenshotFileName } = require('../lib/screenshots');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodsir-tx-'));
  return { dir, file: path.join(dir, 'records.json') };
}

test('Transaction headers, row round-trip, and positive refund amounts stay consistent', () => {
  assert.deepEqual(TRANSACTION_HEADERS, [
    'Transaction ID',
    'Order ID',
    'Account ID',
    'Delivery Email',
    'Type',
    'Plan',
    'Amount',
    'Currency',
    'Transaction Date',
    'Screenshot URLs',
    'Notes',
    'Operator',
    'Created At',
    'Provider',
  ]);

  const tx = {
    id: 'TX-1',
    orderId: 'GS-1',
    accountId: 'C0004',
    deliveryEmail: 'buyer@goodsir.vip',
    type: 'Refund',
    plan: 'Ultra',
    amount: 50,
    currency: 'CNY',
    transactionDate: '2026-12-18',
    screenshotUrl: 'https://drive.google.com/file/d/abc/view',
    notes: '10-day ban 50% refund',
    operator: 'sir1',
    createdAt: '2026-12-18T08:00:00.000Z',
    synthetic: false,
  };
  const parsed = rowToTransaction(transactionToRow(tx));
  assert.equal(parsed.amount, 50);
  assert.equal(parsed.type, 'Refund');
  assert.equal(parsed.accountId, 'C0004');
  assert.deepEqual(parsed.screenshotUrls, ['https://drive.google.com/file/d/abc/view']);

  const multi = rowToTransaction([
    'TX-3',
    'GS-1',
    'C0004',
    'buyer@goodsir.vip',
    'Refund',
    'Ultra',
    50,
    'CNY',
    '2026-12-18',
    'https://drive.google.com/file/d/one/view\nhttps://drive.google.com/file/d/two/view',
    'two shots',
    'sir1',
    '2026-12-18T08:00:00.000Z',
  ]);
  assert.equal(multi.screenshotUrls.length, 2);
  assert.equal(multi.screenshotUrl, 'https://drive.google.com/file/d/one/view');
  assert.equal(
    serializeScreenshotUrls(multi.screenshotUrls),
    'https://drive.google.com/file/d/one/view\nhttps://drive.google.com/file/d/two/view'
  );
  assert.deepEqual(parseScreenshotUrls('https://drive.google.com/file/d/legacy/view'), [
    'https://drive.google.com/file/d/legacy/view',
  ]);

  const negativeStored = rowToTransaction([
    'TX-2',
    'GS-1',
    '',
    '',
    'Refund',
    'Max',
    -80,
    'CNY',
    '2026-12-19',
    '',
    '',
    'sir1',
    '',
  ]);
  assert.equal(negativeStored.amount, 80);
});

test('Legacy paid orders use baseline Initial totals without double-counting a logged Initial', () => {
  const record = {
    id: 'GS-LEGACY',
    paid: '是',
    price: 2999,
    currency: 'CNY',
    plan: 'Claude',
    planDetail: 'Max',
    startDate: '11/11/2026',
    createdAt: '2026-11-11T09:30:00.000Z',
    paymentScreenshot: '/uploads/screenshots/chen.png',
    deliveryEmail: 'chen.claude@goodsir.vip',
    updatedBy: 'sir1',
  };

  const legacyOnly = computeOrderTotals(record, []);
  assert.equal(legacyOnly.totalPaid, 2999);
  assert.equal(legacyOnly.totalRefunded, 0);
  assert.equal(legacyOnly.netReceived, 2999);
  assert.equal(legacyOnly.timeline.length, 1);
  assert.equal(legacyOnly.timeline[0].synthetic, true);
  assert.equal(legacyOnly.timeline[0].type, 'Initial');
  assert.equal(legacyOnly.timeline[0].operator, '');
  assert.equal(
    computeOrderTotals({ ...record, updatedBy: 'sir2' }, []).timeline[0].operator,
    ''
  );

  const withUpgradeRefund = computeOrderTotals(record, [
    {
      id: 'TX-U',
      orderId: 'GS-LEGACY',
      type: 'Upgrade',
      amount: 800,
      transactionDate: '2026-12-10',
      createdAt: '2026-12-10T04:00:00.000Z',
    },
    {
      id: 'TX-R',
      orderId: 'GS-LEGACY',
      type: 'Refund',
      amount: 400,
      transactionDate: '2026-12-18',
      createdAt: '2026-12-18T08:00:00.000Z',
    },
  ]);
  assert.equal(withUpgradeRefund.totalPaid, 3799);
  assert.equal(withUpgradeRefund.totalRefunded, 400);
  assert.equal(withUpgradeRefund.netReceived, 3399);
  assert.equal(withUpgradeRefund.timeline[0].synthetic, true);

  const loggedInitial = [
    {
      id: 'TX-I',
      orderId: 'GS-LEGACY',
      type: 'Initial',
      amount: 2999,
      transactionDate: '2026-11-11',
      createdAt: '2026-11-11T09:30:00.000Z',
    },
    {
      id: 'TX-U',
      orderId: 'GS-LEGACY',
      type: 'Upgrade',
      amount: 800,
      transactionDate: '2026-12-10',
      createdAt: '2026-12-10T04:00:00.000Z',
    },
  ];
  assert.equal(hasInitialTransaction(loggedInitial, 'GS-LEGACY'), true);
  const noDoubleCount = computeOrderTotals(record, loggedInitial);
  assert.equal(noDoubleCount.totalPaid, 3799);
  assert.equal(noDoubleCount.timeline.every((tx) => !tx.synthetic), true);
  assert.equal(buildOrderTimeline(record, loggedInitial).length, 2);
});

test('Transaction validation keeps Amount positive and parent sync only for Upgrade/Renewal', () => {
  const ok = validateTransactionInput({
    orderId: 'GS-1',
    type: '退款',
    amount: 50,
    currency: 'cny',
    transactionDate: '18/12/2026',
    notes: '10-day ban 50% refund',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.type, 'Refund');
  assert.equal(ok.data.amount, 50);
  assert.equal(ok.data.transactionDate, '2026-12-18');
  assert.equal(ok.data.currency, 'CNY');

  const zeroInitial = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Initial',
    amount: 0,
    transactionDate: '2026-12-09',
  });
  assert.equal(zeroInitial.ok, true);
  assert.equal(zeroInitial.data.amount, 0);

  const negative = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Refund',
    amount: -50,
    transactionDate: '2026-12-18',
  });
  assert.equal(negative.ok, false);

  const badSync = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Refund',
    amount: 10,
    transactionDate: '2026-12-18',
    syncParent: true,
  });
  assert.equal(badSync.ok, false);

  const upgrade = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Upgrade',
    amount: 800,
    plan: 'Ultra',
    transactionDate: '2026-12-10',
    syncParent: true,
    syncPlanDetail: 'Ultra',
    syncNextRenewalDate: '13/01/2027',
  });
  assert.equal(upgrade.ok, true);
  assert.deepEqual(applyParentSyncPatch({ planDetail: 'Max' }, upgrade.data), {
    planDetail: 'Ultra',
    nextRenewalDate: '13/01/2027',
  });
});

test('Transaction screenshot filenames include YYYY-MM-type without colliding with original shots', () => {
  const original = buildScreenshotFileName({
    startDate: '09/12/2026',
    recordId: 'GS-1',
    ext: 'png',
    timestamp: 1,
    rand: 'abcd',
  });
  const upgrade = buildScreenshotFileName({
    startDate: '10/12/2026',
    recordId: 'TX-1',
    ext: 'jpg',
    timestamp: 2,
    rand: 'efgh',
    kind: 'upgrade',
    plan: 'Ultra',
  });
  const initial = buildScreenshotFileName({
    startDate: '09/12/2026',
    recordId: 'TX-0',
    ext: 'png',
    timestamp: 3,
    rand: 'ijkl',
    kind: 'initial',
    plan: 'Max',
  });
  const renewal = buildScreenshotFileName({
    startDate: '13/01/2027',
    recordId: 'TX-3',
    ext: 'png',
    timestamp: 4,
    rand: 'mnop',
    kind: 'renewal',
    plan: 'Ultra',
  });
  const refund = buildScreenshotFileName({
    startDate: '18/12/2026',
    recordId: 'TX-4',
    ext: 'png',
    timestamp: 5,
    rand: 'qrst',
    kind: 'refund',
    plan: 'Pro',
  });
  const blankPlan = buildScreenshotFileName({
    startDate: '10/12/2026',
    recordId: 'TX-5',
    ext: 'jpg',
    timestamp: 6,
    rand: 'uvwx',
    kind: 'upgrade',
    plan: '',
  });
  assert.equal(original, '2026-12_GS-1_1_abcd.png');
  assert.equal(upgrade, '2026-12-upgrade-Ultra_TX-1_2_efgh.jpg');
  assert.equal(initial, '2026-12-initial-Max_TX-0_3_ijkl.png');
  assert.equal(renewal, '2027-01-renewal-Ultra_TX-3_4_mnop.png');
  assert.equal(refund, '2026-12-refund-Pro_TX-4_5_qrst.png');
  assert.equal(blankPlan, '2026-12-upgrade_TX-5_6_uvwx.jpg');
});

test('Apps Script source creates Transactions sheet and never writes GoodSirRecords T:Z', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'google-apps-script', 'Code.gs'), 'utf8');
  assert.match(src, /TRANSACTIONS_SHEET_NAME = 'Transactions'/);
  assert.match(src, /action === 'getTransactions'/);
  assert.match(src, /action === 'addTransaction'/);
  assert.match(src, /action === 'updateTransaction'/);
  assert.match(src, /action === 'deleteTransaction'/);
  assert.match(src, /maybeLogInitialTransaction/);
  assert.match(src, /companyReceivedAmount/);
  assert.match(src, /resolveInitialCompanyAmount/);
  assert.match(src, /refundOffset/);
  assert.match(src, /¥0 退款需填写备注或上传截图/);
  assert.match(src, /退款抵扣转入新单/);
  assert.match(src, /旧单退款抵扣写入失败，已回滚首付流水/);
  assert.match(src, /v22 · Sync order price and validate synced plan from transactions/);
  assert.match(src, /shutdownRefund/);
  assert.match(src, /关停无需退款：/);
  assert.match(src, /已支付订单从 ON 关停为 OFF 时/);
  assert.match(src, /ACCOUNT_ID_COLUMN = 20/);
  assert.match(src, /getRange\(2, ACCOUNT_ID_COLUMN, lastRow - 1, 1\)\.getValues\(\)/);
  assert.doesNotMatch(src, /getRange\(2, ACCOUNT_ID_COLUMN[\s\S]{0,40}setValues/);
  assert.doesNotMatch(src, /getRange\('T1:Z1'\)\.setValues/);
  assert.match(src, /if \(kindToken\) monthPart \+= '-' \+ kindToken/);
  assert.match(src, /if \(planToken && planToken\.toLowerCase\(\) !== providerToken\.toLowerCase\(\)\) monthPart \+= '-' \+ planToken/);
  assert.match(src, /Screenshot URLs/);
  assert.match(src, /operator: '',/);
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(appSrc, /Array\.from\(txAppendInput\.files \|\| \[\]\)/);
  assert.match(appSrc, /appendScreenshots: true/);
  assert.match(appSrc, /requireScreenshot: false/);
  assert.match(appSrc, /补传首付截图/);
  assert.match(appSrc, /syncInitialBackfillChip/);
  assert.match(appSrc, /prepareLegacyInitialBackfill/);
  assert.match(appSrc, /lookupOfficialCompanyNet/);
  assert.match(appSrc, /尚未写入公司实收流水，暂按订单成交价显示/);
  assert.match(appSrc, /data-edit-tx=/);
  assert.match(appSrc, /startEditTransaction/);
  assert.match(appSrc, /已更新该条流水/);
  assert.match(appSrc, /保存修改/);
  assert.match(appSrc, /scrollTxModalToTop/);
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(htmlSrc, /前往收支流水管理收款 \/ 退款与截图/);
  assert.match(htmlSrc, /id="edit-open-tx-btn">查看收支流水/);
  assert.match(htmlSrc, /补录首付（仅旧订单）/);
  assert.match(htmlSrc, /客户成交价（含销售抽成）/);
  assert.match(htmlSrc, /公司实收首付（扣抽成后实际到账）/);
  assert.match(htmlSrc, /公司累计实收/);
  assert.match(htmlSrc, /公司累计实退/);
  assert.match(htmlSrc, /公司实收净额/);
  assert.match(htmlSrc, /公司实收\/实退金额（正数）/);
  assert.match(htmlSrc, /填公司实际到账或实际退出的金额（扣掉销售抽成），非客户标价。/);
  assert.match(htmlSrc, /按定价重算/);
  assert.match(htmlSrc, /id="tx-form-title">\+ 记一笔/);
  assert.match(htmlSrc, /id="tx-cancel-edit-btn">取消编辑/);
  assert.match(htmlSrc, /关联旧单退款抵扣/);
  assert.match(htmlSrc, /本次客户实际补付 \(¥\)/);
  assert.match(htmlSrc, /id="reg-refund-offset-preview"/);
  assert.match(appSrc, /validateRefundOffsetDraft/);
  assert.match(appSrc, /关联旧单退款抵扣|refundOffset/);
  assert.match(htmlSrc, /已有截图会自动保留/);
  assert.doesNotMatch(htmlSrc, /id="edit-screenshot"/);
  assert.doesNotMatch(htmlSrc, /收款截图上传 <span class="opt-badge" id="edit-screenshot-badge"/);
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  assert.match(cssSrc, /\.tx-type-selector \.toggle-chip input:checked \+ span/);
  assert.match(cssSrc, /\.tx-event\.is-editing/);
});

test('Local API logs Initial, records Upgrade/Renewal/Refund, syncs parent order, and keeps original screenshot', async () => {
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
    const unauth = await fetch(`${baseUrl}/api/transactions`);
    assert.equal(unauth.status, 401);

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
        name: '流水客户',
        email: 'ledger@example.com',
        plan: 'Claude',
        planDetail: 'Max',
        price: 2999,
        currency: 'CNY',
        paid: '是',
        delivered: '是',
        deliveryEmail: 'ledger.claude@goodsir.vip',
        accountStatus: 'ON',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        warrantyTier: 'Yes',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).record;
    const originalShot = created.paymentScreenshot;
    assert.ok(originalShot);
    assert.match(
      originalShot,
      /^\/uploads\/screenshots\/ledger\.claude%40goodsir\.vip\/2026-12-initial-Claude-Max_/
    );

    const listed = await fetch(`${baseUrl}/api/transactions?orderId=${encodeURIComponent(created.id)}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.equal(listedBody.transactions.length, 1);
    assert.equal(listedBody.transactions[0].type, 'Initial');
    assert.equal(listedBody.transactions[0].amount, 2999);
    assert.equal(listedBody.totalPaid, 2999);
    assert.equal(listedBody.netReceived, 2999);
    assert.equal(listedBody.timeline[0].synthetic, false);
    assert.ok(listedBody.transactions[0].screenshotUrl);
    assert.equal(listedBody.transactions[0].operator, 'sir1');

    const upgradeRes = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: created.id,
        type: 'Upgrade',
        amount: 800,
        currency: 'CNY',
        transactionDate: '2026-12-10',
        plan: 'Ultra',
        notes: 'Mid-cycle upgrade Max -> Ultra to 2027-01-13',
        screenshotData: TINY_PNG_BASE64,
        screenshotMime: 'image/png',
        syncParent: true,
        syncPlanDetail: 'Ultra',
        syncNextRenewalDate: '13/01/2027',
      }),
    });
    assert.equal(upgradeRes.status, 201);
    const upgraded = await upgradeRes.json();
    assert.equal(upgraded.transaction.type, 'Upgrade');
    assert.equal(upgraded.transaction.amount, 800);
    assert.match(upgraded.transaction.screenshotUrl, /2026-12-upgrade-Claude-Ultra_/);
    assert.match(
      upgraded.transaction.screenshotUrl,
      /^\/uploads\/screenshots\/ledger\.claude%40goodsir\.vip\/2026-12-upgrade-Claude-Ultra_/
    );
    assert.equal(upgraded.record.planDetail, 'Ultra');
    assert.equal(upgraded.record.nextRenewalDate, '13/01/2027');
    assert.equal(upgraded.record.paymentScreenshot, originalShot);
    assert.equal(upgraded.totalPaid, 3799);
    assert.equal(upgraded.netReceived, 3799);

    const refundRes = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: created.id,
        type: 'Refund',
        amount: 400,
        currency: 'CNY',
        transactionDate: '2026-12-18',
        plan: 'Ultra',
        notes: '10-day ban 50% refund',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
      }),
    });
    assert.equal(refundRes.status, 201);
    const refunded = await refundRes.json();
    assert.equal(refunded.transaction.amount, 400);
    assert.match(refunded.transaction.screenshotUrl, /2026-12-refund-Claude-Ultra_/);
    assert.match(
      refunded.transaction.screenshotUrl,
      /^\/uploads\/screenshots\/ledger\.claude%40goodsir\.vip\/2026-12-refund-Claude-Ultra_/
    );
    assert.equal(refunded.transaction.screenshotUrls.length, 1);

    const multiShotRes = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: created.id,
        type: 'Refund',
        amount: 10,
        currency: 'CNY',
        transactionDate: '2026-12-19',
        plan: 'Ultra',
        notes: 'reseller settlement with chat + transfer shots',
        screenshots: [
          { data: TINY_PNG_BASE64, mime: 'image/png', fileName: 'chat.png' },
          { data: TINY_PNG_BASE64, mime: 'image/png', fileName: 'transfer.png' },
        ],
      }),
    });
    assert.equal(multiShotRes.status, 201);
    const multiShot = await multiShotRes.json();
    assert.equal(multiShot.transaction.screenshotUrls.length, 2);
    assert.match(multiShot.transaction.screenshotUrls[0], /2026-12-refund-Claude-Ultra_/);
    assert.match(multiShot.transaction.screenshotUrls[1], /2026-12-refund-Claude-Ultra_/);
    assert.notEqual(multiShot.transaction.screenshotUrls[0], multiShot.transaction.screenshotUrls[1]);

    const appendRes = await fetch(
      `${baseUrl}/api/transactions/${encodeURIComponent(multiShot.transaction.id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          appendScreenshots: true,
          screenshots: [{ data: TINY_PNG_BASE64, mime: 'image/png', fileName: 'followup.png' }],
        }),
      }
    );
    assert.equal(appendRes.status, 200);
    const appended = await appendRes.json();
    assert.equal(appended.transaction.screenshotUrls.length, 3);
    assert.equal(refunded.totalPaid, 3799);
    assert.equal(refunded.totalRefunded, 400);
    assert.equal(refunded.netReceived, 3399);
    assert.equal(refunded.record.paymentScreenshot, originalShot);

    const renewalRes = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: created.id,
        type: 'Renewal',
        amount: 2999,
        currency: 'CNY',
        transactionDate: '2027-01-13',
        plan: 'Ultra',
        notes: 'Monthly renewal',
        syncParent: true,
        syncNextRenewalDate: '13/02/2027',
      }),
    });
    assert.equal(renewalRes.status, 201);
    const renewed = await renewalRes.json();
    assert.equal(renewed.record.nextRenewalDate, '13/02/2027');
    assert.equal(renewed.totalPaid, 6798);
    assert.equal(renewed.totalRefunded, 410);
    assert.equal(renewed.netReceived, 6388);

    const dupInitial = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: created.id,
        type: 'Initial',
        amount: 2999,
        transactionDate: '2026-12-09',
      }),
    });
    assert.equal(dupInitial.status, 409);

    const recordsAfter = await fetch(`${baseUrl}/api/records`, { headers: { Cookie: cookie } });
    const recordsBody = await recordsAfter.json();
    assert.equal(recordsBody.records.length, 1);
    assert.equal(recordsBody.records[0].id, created.id);

    const txId = refunded.transaction.id;
    const delTx = await fetch(`${baseUrl}/api/transactions/${encodeURIComponent(txId)}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(delTx.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Legacy local rows without Initial transactions still show baseline totals', async () => {
  const { dir, file } = createTempDbPath();
  fs.writeFileSync(
    file,
    JSON.stringify(
      [
        {
          id: 'GS-OLD-1',
          name: '旧客户',
          email: 'old@example.com',
          plan: 'Claude',
          planDetail: 'Pro',
          price: 199,
          currency: 'CNY',
          paid: '是',
          delivered: '否',
          startDate: '01/12/2026',
          nextRenewalDate: '01/01/2027',
          paymentScreenshot: '',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          updatedBy: 'sir1',
        },
      ],
      null,
      2
    )
  );
  fs.writeFileSync(path.join(dir, 'transactions.json'), '[]');
  fs.writeFileSync(path.join(dir, 'admins.json'), '[]');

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
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sir1', password: 'pass111' }),
    });
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';
    const res = await fetch(`${baseUrl}/api/transactions?orderId=GS-OLD-1`, {
      headers: { Cookie: cookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.transactions.length, 0);
    assert.equal(body.timeline.length, 1);
    assert.equal(body.timeline[0].synthetic, true);
    assert.equal(body.timeline[0].amount, 199);
    assert.equal(body.totalPaid, 199);
    assert.equal(body.netReceived, 199);

    const backfill = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: 'GS-OLD-1',
        type: 'Initial',
        amount: 199,
        currency: 'CNY',
        transactionDate: '2026-12-01',
        plan: 'Pro',
        notes: '补传首付截图',
        screenshots: [{ data: TINY_PNG_BASE64, mime: 'image/png', fileName: 'legacy-pay.png' }],
      }),
    });
    assert.equal(backfill.status, 201);
    const backfillBody = await backfill.json();
    assert.equal(backfillBody.transaction.type, 'Initial');
    assert.equal(backfillBody.transaction.screenshotUrls.length, 1);
    const after = await fetch(`${baseUrl}/api/transactions?orderId=GS-OLD-1`, {
      headers: { Cookie: cookie },
    });
    const afterBody = await after.json();
    assert.equal(afterBody.transactions.length, 1);
    assert.equal(afterBody.timeline[0].synthetic, false);
    assert.equal(afterBody.totalPaid, 199);
    assert.equal(afterBody.netReceived, 199);

    const dupInitial = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: 'GS-OLD-1',
        type: 'Initial',
        amount: 199,
        transactionDate: '2026-12-01',
      }),
    });
    assert.equal(dupInitial.status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Initial company amount keeps 0 and only falls back to price when omitted', () => {
  assert.equal(resolveInitialCompanyAmount({ price: 340 }, 270), 270);
  assert.equal(resolveInitialCompanyAmount({ price: 340 }, 0), 0);
  assert.equal(resolveInitialCompanyAmount({ price: 340, companyReceivedAmount: 0 }, undefined), 0);
  assert.equal(resolveInitialCompanyAmount({ price: 340 }, undefined), 340);
  assert.equal(resolveInitialCompanyAmount({ price: 340 }, null), 340);
  assert.equal(resolveInitialCompanyAmount({ price: 340 }, ''), 340);
});

test('Paid orders store customer sale price separately from company net Initial cash', async () => {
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

  async function createPaid(overrides) {
    const res = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: '分账客户',
        email: `${overrides.emailLocal}@example.com`,
        plan: 'Claude',
        planDetail: 'Pro',
        price: 340,
        currency: 'CNY',
        paid: '是',
        delivered: '否',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        warrantyTier: 'Yes',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
        ...overrides,
      }),
    });
    return res;
  }

  let cookie = '';
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sir1', password: 'pass111' }),
    });
    cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';

    const distinctRes = await createPaid({ emailLocal: 'split-net', companyReceivedAmount: 270 });
    assert.equal(distinctRes.status, 201);
    const distinct = (await distinctRes.json()).record;
    assert.equal(distinct.price, 340);
    const distinctTx = await fetch(`${baseUrl}/api/transactions?orderId=${encodeURIComponent(distinct.id)}`, {
      headers: { Cookie: cookie },
    });
    const distinctBody = await distinctTx.json();
    assert.equal(distinctBody.transactions.length, 1);
    assert.equal(distinctBody.transactions[0].type, 'Initial');
    assert.equal(distinctBody.transactions[0].amount, 270);
    assert.equal(distinctBody.totalPaid, 270);
    assert.equal(distinctBody.netReceived, 270);

    const zeroRes = await createPaid({ emailLocal: 'split-zero', companyReceivedAmount: 0 });
    assert.equal(zeroRes.status, 201);
    const zero = (await zeroRes.json()).record;
    assert.equal(zero.price, 340);
    const zeroTx = await fetch(`${baseUrl}/api/transactions?orderId=${encodeURIComponent(zero.id)}`, {
      headers: { Cookie: cookie },
    });
    const zeroBody = await zeroTx.json();
    assert.equal(zeroBody.transactions[0].amount, 0);
    assert.equal(zeroBody.totalPaid, 0);
    assert.equal(zeroBody.netReceived, 0);

    const omittedRes = await createPaid({ emailLocal: 'split-omit' });
    assert.equal(omittedRes.status, 201);
    const omitted = (await omittedRes.json()).record;
    assert.equal(omitted.price, 340);
    const omittedTx = await fetch(`${baseUrl}/api/transactions?orderId=${encodeURIComponent(omitted.id)}`, {
      headers: { Cookie: cookie },
    });
    const omittedBody = await omittedTx.json();
    assert.equal(omittedBody.transactions[0].amount, 340);
    assert.equal(omittedBody.totalPaid, 340);
    assert.equal(omittedBody.netReceived, 340);

    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    const storedDistinct = stored.find((row) => row.id === distinct.id);
    assert.equal(storedDistinct.price, 340);
    assert.equal(storedDistinct.companyReceivedAmount, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Local API edits an existing transaction amount, date, notes, and preserves screenshots', async () => {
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
        name: '编辑流水客户',
        email: 'edit-tx@example.com',
        plan: 'Claude',
        planDetail: 'Max',
        price: 2999,
        companyReceivedAmount: 2899,
        currency: 'CNY',
        paid: '是',
        delivered: '是',
        deliveryEmail: 'edit.claude@goodsir.vip',
        accountStatus: 'ON',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        warrantyTier: 'Yes',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).record;

    const listed = await fetch(`${baseUrl}/api/transactions?orderId=${encodeURIComponent(created.id)}`, {
      headers: { Cookie: cookie },
    });
    const listedBody = await listed.json();
    const initial = listedBody.transactions[0];
    assert.equal(initial.type, 'Initial');
    assert.equal(initial.amount, 2899);
    const originalShots = [...(initial.screenshotUrls || [])];
    assert.ok(originalShots.length >= 1);

    const zeroRes = await fetch(`${baseUrl}/api/transactions/${encodeURIComponent(initial.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        type: 'Initial',
        amount: 0,
        currency: 'CNY',
        transactionDate: '2026-12-09',
        plan: 'Max',
        notes: '公司实收首付改为 0',
        screenshotUrls: originalShots,
      }),
    });
    assert.equal(zeroRes.status, 200);
    const zeroBody = await zeroRes.json();
    assert.equal(zeroBody.transaction.amount, 0);
    assert.equal(zeroBody.transaction.type, 'Initial');
    assert.deepEqual(zeroBody.transaction.screenshotUrls, originalShots);
    assert.equal(zeroBody.totalPaid, 0);
    assert.equal(zeroBody.totalRefunded, 0);
    assert.equal(zeroBody.netReceived, 0);

    const restoreRes = await fetch(`${baseUrl}/api/transactions/${encodeURIComponent(initial.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        type: 'Initial',
        amount: 2750,
        currency: 'USD',
        transactionDate: '2026-12-11',
        plan: 'Max-edit',
        notes: '更正公司实收首付与日期',
      }),
    });
    assert.equal(restoreRes.status, 200);
    const restored = await restoreRes.json();
    assert.equal(restored.transaction.amount, 2750);
    assert.equal(restored.transaction.currency, 'USD');
    assert.equal(restored.transaction.transactionDate, '2026-12-11');
    assert.equal(restored.transaction.plan, 'Max-edit');
    assert.equal(restored.transaction.notes, '更正公司实收首付与日期');
    assert.deepEqual(restored.transaction.screenshotUrls, originalShots);
    assert.equal(restored.totalPaid, 2750);
    assert.equal(restored.netReceived, 2750);

    const upgradeRes = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: created.id,
        type: 'Upgrade',
        amount: 800,
        currency: 'CNY',
        transactionDate: '2026-12-15',
        plan: 'Ultra',
        notes: 'upgrade before edit',
        screenshots: [{ data: TINY_PNG_BASE64, mime: 'image/png', fileName: 'upgrade.png' }],
      }),
    });
    assert.equal(upgradeRes.status, 201);
    const upgraded = await upgradeRes.json();
    const upgradeShots = [...(upgraded.transaction.screenshotUrls || [])];
    assert.equal(upgradeShots.length, 1);

    const editUpgradeRes = await fetch(
      `${baseUrl}/api/transactions/${encodeURIComponent(upgraded.transaction.id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          type: 'Upgrade',
          amount: 650,
          currency: 'CNY',
          transactionDate: '2026-12-16',
          plan: 'Ultra',
          notes: 'edited upgrade amount and date',
          screenshotUrls: upgradeShots,
        }),
      }
    );
    assert.equal(editUpgradeRes.status, 200);
    const editedUpgrade = await editUpgradeRes.json();
    assert.equal(editedUpgrade.transaction.amount, 650);
    assert.equal(editedUpgrade.transaction.transactionDate, '2026-12-16');
    assert.equal(editedUpgrade.transaction.notes, 'edited upgrade amount and date');
    assert.deepEqual(editedUpgrade.transaction.screenshotUrls, upgradeShots);
    assert.equal(editedUpgrade.totalPaid, 3400);
    assert.equal(editedUpgrade.netReceived, 3400);

    const appendEditRes = await fetch(
      `${baseUrl}/api/transactions/${encodeURIComponent(upgraded.transaction.id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          type: 'Upgrade',
          amount: 650,
          currency: 'CNY',
          transactionDate: '2026-12-16',
          plan: 'Ultra',
          notes: 'edited upgrade amount and date',
          screenshotUrls: upgradeShots,
          appendScreenshots: true,
          screenshots: [{ data: TINY_PNG_BASE64, mime: 'image/png', fileName: 'upgrade-extra.png' }],
        }),
      }
    );
    assert.equal(appendEditRes.status, 200);
    const appendedEdit = await appendEditRes.json();
    assert.equal(appendedEdit.transaction.screenshotUrls.length, 2);
    assert.equal(appendedEdit.transaction.screenshotUrls[0], upgradeShots[0]);
    assert.equal(appendedEdit.totalPaid, 3400);
    assert.equal(appendedEdit.netReceived, 3400);

    const after = await fetch(`${baseUrl}/api/transactions?orderId=${encodeURIComponent(created.id)}`, {
      headers: { Cookie: cookie },
    });
    const afterBody = await after.json();
    const editedInitial = afterBody.transactions.find((tx) => tx.id === initial.id);
    assert.equal(editedInitial.amount, 2750);
    assert.equal(editedInitial.notes, '更正公司实收首付与日期');
    assert.deepEqual(editedInitial.screenshotUrls, originalShots);
    assert.equal(afterBody.totalPaid, 3400);
    assert.equal(afterBody.netReceived, 3400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Parent sync validates syncPrice and applies price together with plan and renewal', () => {
  const base = {
    orderId: 'GS-1',
    type: 'Upgrade',
    amount: 500,
    plan: 'Ultra',
    transactionDate: '2026-12-10',
    syncParent: true,
    syncPlanDetail: 'Ultra',
    syncNextRenewalDate: '13/01/2027',
  };
  const synced = validateTransactionInput({ ...base, syncPrice: '1400.5' });
  assert.equal(synced.ok, true);
  assert.equal(synced.data.syncPrice, 1400.5);
  assert.deepEqual(
    applyParentSyncPatch({ planDetail: 'Max', nextRenewalDate: '13/12/2026', price: 1799 }, synced.data),
    { planDetail: 'Ultra', nextRenewalDate: '13/01/2027', price: 1400.5 }
  );

  const blank = validateTransactionInput({ ...base, syncPrice: '' });
  assert.equal(blank.ok, true);
  assert.equal(blank.data.syncPrice, '');
  assert.deepEqual(
    applyParentSyncPatch({ planDetail: 'Max', nextRenewalDate: '13/12/2026', price: 1799 }, blank.data),
    { planDetail: 'Ultra', nextRenewalDate: '13/01/2027' }
  );

  const zero = validateTransactionInput({ ...base, syncPrice: 0 });
  assert.equal(zero.ok, true);
  assert.equal(applyParentSyncPatch({ planDetail: 'Max', price: 1799 }, zero.data).price, 0);

  const renewal = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Renewal',
    amount: 1400,
    transactionDate: '2027-01-13',
    syncParent: true,
    syncPrice: 1500,
    syncNextRenewalDate: '13/02/2027',
  });
  assert.equal(renewal.ok, true);
  assert.deepEqual(applyParentSyncPatch({ planDetail: 'Ultra', price: 1400 }, renewal.data), {
    nextRenewalDate: '13/02/2027',
    price: 1500,
  });

  const unchecked = validateTransactionInput({ ...base, syncParent: false, syncPrice: -5 });
  assert.equal(unchecked.ok, true);
  assert.equal(unchecked.data.syncPrice, '');

  for (const bad of [-1, 'abc', 'NaN', 'Infinity', true, {}]) {
    const res = validateTransactionInput({ ...base, syncPrice: bad });
    assert.equal(res.ok, false, 'should reject syncPrice ' + JSON.stringify(bad));
    assert.equal(res.errors.syncPrice, '同步后的客户成交价需为大于或等于 0 的数字');
  }
});

test('Synced 具体计划 must belong to the order 购买方案 unless it is the stored legacy value', () => {
  const claude = { plan: 'Claude', planDetail: 'Max' };
  const ok = validateParentSyncAgainstOrder(claude, {
    syncParent: true,
    type: 'Upgrade',
    syncPlanDetail: 'Ultra',
  });
  assert.equal(ok.ok, true);
  const bad = validateParentSyncAgainstOrder(claude, {
    syncParent: true,
    type: 'Upgrade',
    syncPlanDetail: 'Pro 200',
  });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /请选择 Claude 的具体计划/);
  const legacy = validateParentSyncAgainstOrder(
    { plan: 'Claude', planDetail: 'Team Legacy' },
    { syncParent: true, type: 'Upgrade', syncPlanDetail: 'Team Legacy' }
  );
  assert.equal(legacy.ok, true);
  const renewal = validateParentSyncAgainstOrder(claude, {
    syncParent: true,
    type: 'Renewal',
    syncPlanDetail: 'Pro 200',
  });
  assert.equal(renewal.ok, true);
  const tbd = validateParentSyncAgainstOrder(
    { plan: 'TBD', planDetail: '' },
    { syncParent: true, type: 'Upgrade', syncPlanDetail: 'anything' }
  );
  assert.equal(tbd.ok, true);
});

test('Local API syncs new selling price to the order and rejects invalid price or plan', async () => {
  const { dir, file } = createTempDbPath();
  const { server } = createApp({
    adminAccounts: 'sir1:pass111',
    sessionSecret: 'unit-test-secret',
    screenshotDir: path.join(dir, 'screenshots'),
    storeOptions: { storageMode: 'local', localFilePath: file, seedDemo: false },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  try {
    const loginRes = await fetch(baseUrl + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sir1', password: 'pass111' }),
    });
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';
    const createRes = await fetch(baseUrl + '/api/records', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Cong',
        email: 'cong@example.com',
        plan: 'Claude',
        planDetail: 'Max',
        price: 1799,
        currency: 'CNY',
        paid: '是',
        delivered: '是',
        deliveryEmail: 'cong.claude@goodsir.vip',
        accountStatus: 'ON',
        startDate: '09/12/2026',
        nextRenewalDate: '09/01/2027',
        warrantyTier: 'Yes',
        paymentScreenshotData: TINY_PNG_BASE64,
        paymentScreenshotMime: 'image/png',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).record;
    const post = (body) =>
      fetch(baseUrl + '/api/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ orderId: created.id, currency: 'CNY', ...body }),
      });
    const getRecord = async () => {
      const res = await fetch(baseUrl + '/api/records', { headers: { Cookie: cookie } });
      return (await res.json()).records.find((r) => r.id === created.id);
    };

    const upgradeRes = await post({
      type: 'Upgrade',
      amount: 300,
      transactionDate: '2026-12-20',
      plan: 'Ultra',
      syncParent: true,
      syncPlanDetail: 'Ultra',
      syncPrice: 1400,
      syncNextRenewalDate: '13/01/2027',
    });
    assert.equal(upgradeRes.status, 201);
    const upgraded = await upgradeRes.json();
    assert.equal(upgraded.record.planDetail, 'Ultra');
    assert.equal(upgraded.record.price, 1400);
    assert.equal(upgraded.record.nextRenewalDate, '13/01/2027');

    const renewalRes = await post({
      type: 'Renewal',
      amount: 1400,
      transactionDate: '2027-01-13',
      plan: 'Ultra',
      syncParent: true,
      syncPrice: '',
      syncNextRenewalDate: '13/02/2027',
    });
    assert.equal(renewalRes.status, 201);
    const renewed = await renewalRes.json();
    assert.equal(renewed.record.price, 1400);
    assert.equal(renewed.record.planDetail, 'Ultra');
    assert.equal(renewed.record.nextRenewalDate, '13/02/2027');

    const before = await getRecord();
    const txCountBefore = (await (await fetch(baseUrl + '/api/transactions?orderId=' + encodeURIComponent(created.id), { headers: { Cookie: cookie } })).json()).transactions.length;

    const negative = await post({
      type: 'Upgrade',
      amount: 10,
      transactionDate: '2027-01-20',
      syncParent: true,
      syncPlanDetail: 'Max',
      syncPrice: -1,
    });
    assert.equal(negative.status, 400);
    assert.equal((await negative.json()).errors.syncPrice, '同步后的客户成交价需为大于或等于 0 的数字');

    const nonNumeric = await post({
      type: 'Renewal',
      amount: 10,
      transactionDate: '2027-01-20',
      syncParent: true,
      syncPrice: 'abc',
    });
    assert.equal(nonNumeric.status, 400);

    const wrongPlan = await post({
      type: 'Upgrade',
      amount: 10,
      transactionDate: '2027-01-20',
      syncParent: true,
      syncPlanDetail: 'Pro 200',
      syncPrice: 999,
    });
    assert.equal(wrongPlan.status, 400);
    assert.match((await wrongPlan.json()).message, /请选择 Claude 的具体计划/);

    const after = await getRecord();
    assert.equal(after.price, before.price);
    assert.equal(after.planDetail, before.planDetail);
    assert.equal(after.nextRenewalDate, before.nextRenewalDate);
    const txCountAfter = (await (await fetch(baseUrl + '/api/transactions?orderId=' + encodeURIComponent(created.id), { headers: { Cookie: cookie } })).json()).transactions.length;
    assert.equal(txCountAfter, txCountBefore);

    // Editing an existing transaction can also sync the price.
    const editRes = await fetch(baseUrl + '/api/transactions/' + encodeURIComponent(renewed.transaction.id), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        type: 'Renewal',
        amount: 1400,
        transactionDate: '2027-01-13',
        syncParent: true,
        syncPrice: 1350,
      }),
    });
    assert.equal(editRes.status, 200);
    assert.equal((await editRes.json()).record.price, 1350);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Frontend sync block uses plan option chips and a synced selling price field', () => {
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(htmlSrc, /同步更新订单当前计划 \/ 成交价 \/ 下次续费时间/);
  assert.match(htmlSrc, /id="tx-sync-plan-container"/);
  assert.match(htmlSrc, /id="tx-sync-price" type="number" step="0.01" min="0"/);
  assert.doesNotMatch(htmlSrc, /<input id="tx-sync-plan" type="text"/);
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(appSrc, /function renderTxSyncPlanSelector/);
  assert.match(appSrc, /name="txSyncPlanDetail"/);
  assert.match(appSrc, /syncPrice: syncChecked \? syncPriceRaw : ''/);
  const gsSrc = fs.readFileSync(path.join(__dirname, '..', 'google-apps-script', 'Code.gs'), 'utf8');
  assert.match(gsSrc, /price: nextPrice/);
  assert.match(gsSrc, /function validateParentSyncAgainstOrder/);
});
