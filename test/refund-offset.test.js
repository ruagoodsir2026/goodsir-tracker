const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../server');
const { createStore } = require('../lib/storeFactory');
const {
  validateTransactionInput,
  validateRefundOffset,
  formatOrderCrossRef,
  remainingRefundableNet,
  parseRefundOffset,
} = require('../lib/transactions');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodsir-offset-'));
  return { dir, file: path.join(dir, 'records.json') };
}

function paidOrder(overrides = {}) {
  return {
    name: '抵扣客户',
    email: 'buyer@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 340,
    companyReceivedAmount: 270,
    currency: 'CNY',
    paid: '是',
    delivered: '是',
    deliveryEmail: 'shared.signin@gmail.com',
    accountStatus: 'ON',
    startDate: '09/12/2026',
    nextRenewalDate: '09/01/2027',
    warrantyTier: 'Yes',
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
    ...overrides,
  };
}

async function withServer(run, { store } = {}) {
  const { dir, file } = createTempDbPath();
  const screenshotDir = path.join(dir, 'screenshots');
  const { server } = createApp({
    adminAccounts: 'sir1:pass111',
    sessionSecret: 'unit-test-secret',
    screenshotDir,
    store:
      store ||
      createStore({
        storageMode: 'local',
        localFilePath: file,
        seedDemo: false,
      }),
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
    await run({ baseUrl, cookie, file, dir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function createRecord(baseUrl, cookie, body) {
  const res = await fetch(`${baseUrl}/api/records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { res, json };
}

async function listOrderTx(baseUrl, cookie, orderId) {
  const res = await fetch(`${baseUrl}/api/transactions?orderId=${encodeURIComponent(orderId)}`, {
    headers: { Cookie: cookie },
  });
  return res.json();
}

test('Zero-amount Refund validation requires a note or screenshot and still rejects negatives', () => {
  const blank = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Refund',
    amount: 0,
    transactionDate: '2026-12-18',
  });
  assert.equal(blank.ok, false);
  assert.match(blank.message, /备注或上传截图/);

  const withNote = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Refund',
    amount: 0,
    transactionDate: '2026-12-18',
    notes: '封号对账，本次不退现金',
  });
  assert.equal(withNote.ok, true);
  assert.equal(withNote.data.amount, 0);

  const withShot = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Refund',
    amount: 0,
    transactionDate: '2026-12-18',
    screenshots: [{ data: TINY_PNG_BASE64, mime: 'image/png' }],
  });
  assert.equal(withShot.ok, true);

  const editKeepsShot = validateTransactionInput(
    {
      orderId: 'GS-1',
      type: 'Refund',
      amount: 0,
      transactionDate: '2026-12-18',
      screenshotUrls: ['/uploads/screenshots/proof.png'],
    },
    { existingScreenshot: '/uploads/screenshots/proof.png' }
  );
  assert.equal(editKeepsShot.ok, true);

  const negative = validateTransactionInput({
    orderId: 'GS-1',
    type: 'Refund',
    amount: -1,
    transactionDate: '2026-12-18',
    notes: 'should still fail',
  });
  assert.equal(negative.ok, false);
});

test('Refund offset helpers bind by order id and label orders by sign-in email plus plan', () => {
  const source = {
    id: 'GS-OLD',
    email: 'customer@example.com',
    deliveryEmail: 'shared.signin@gmail.com',
    plan: 'Claude',
    planDetail: 'Pro',
    accountId: 'C0004',
    paid: '是',
    price: 270,
  };
  assert.equal(formatOrderCrossRef(source), 'shared.signin@gmail.com (Claude Pro)');
  assert.doesNotMatch(formatOrderCrossRef(source), /C0004/);
  assert.equal(parseRefundOffset({ refundOffset: { sourceOrderId: 'GS-OLD' } }).sourceOrderId, 'GS-OLD');

  const remaining = remainingRefundableNet(source, []);
  assert.equal(remaining, 270);

  const ok = validateRefundOffset({
    refundOffset: { sourceOrderId: 'GS-OLD', offsetAmount: 210, cashPaidAmount: 40 },
    paid: '是',
    newInitialAmount: 250,
    sourceRecord: source,
    sourceTransactions: [],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.offsetAmount, 210);

  const tooMuch = validateRefundOffset({
    refundOffset: { sourceOrderId: 'GS-OLD', offsetAmount: 280, cashPaidAmount: 0 },
    paid: '是',
    newInitialAmount: 280,
    sourceRecord: source,
    sourceTransactions: [],
  });
  assert.equal(tooMuch.ok, false);

  const mismatch = validateRefundOffset({
    refundOffset: { sourceOrderId: 'GS-OLD', offsetAmount: 210, cashPaidAmount: 10 },
    paid: '是',
    newInitialAmount: 250,
    sourceRecord: source,
    sourceTransactions: [],
  });
  assert.equal(mismatch.ok, false);
});

test('Local API allows ¥0 Refund with a note or screenshot on add and edit, and rejects blank or negative amounts', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(baseUrl, cookie, paidOrder({ email: 'zero-refund@example.com' }));
    assert.equal(created.res.status, 201);
    const order = created.json.record;

    const blank = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: order.id,
        type: 'Refund',
        amount: 0,
        currency: 'CNY',
        transactionDate: '2026-12-18',
      }),
    });
    assert.equal(blank.status, 400);

    const negative = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: order.id,
        type: 'Refund',
        amount: -5,
        currency: 'CNY',
        transactionDate: '2026-12-18',
        notes: 'negative should fail',
      }),
    });
    assert.equal(negative.status, 400);

    const noted = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: order.id,
        type: 'Refund',
        amount: 0,
        currency: 'CNY',
        transactionDate: '2026-12-18',
        notes: '封号对账，本次不退现金',
      }),
    });
    assert.equal(noted.status, 201);
    const notedBody = await noted.json();
    assert.equal(notedBody.transaction.amount, 0);
    assert.equal(notedBody.transaction.notes, '封号对账，本次不退现金');
    assert.equal(notedBody.totalRefunded, 0);
    assert.equal(notedBody.netReceived, 270);

    const shot = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: order.id,
        type: 'Refund',
        amount: 0,
        currency: 'CNY',
        transactionDate: '2026-12-19',
        screenshots: [{ data: TINY_PNG_BASE64, mime: 'image/png', fileName: 'zero-proof.png' }],
      }),
    });
    assert.equal(shot.status, 201);
    const shotBody = await shot.json();
    assert.equal(shotBody.transaction.amount, 0);
    assert.equal(shotBody.transaction.screenshotUrls.length, 1);

    const edited = await fetch(
      `${baseUrl}/api/transactions/${encodeURIComponent(notedBody.transaction.id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          type: 'Refund',
          amount: 0,
          currency: 'CNY',
          transactionDate: '2026-12-20',
          notes: '更正为零元对账备注',
        }),
      }
    );
    assert.equal(edited.status, 200);
    const editedBody = await edited.json();
    assert.equal(editedBody.transaction.amount, 0);
    assert.equal(editedBody.transaction.notes, '更正为零元对账备注');

    const blankEdit = await fetch(
      `${baseUrl}/api/transactions/${encodeURIComponent(notedBody.transaction.id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          type: 'Refund',
          amount: 0,
          currency: 'CNY',
          transactionDate: '2026-12-20',
          notes: '',
          screenshotUrls: [],
        }),
      }
    );
    assert.equal(blankEdit.status, 400);

    const listed = await listOrderTx(baseUrl, cookie, order.id);
    const zeroRefunds = listed.timeline.filter((tx) => tx.type === 'Refund' && tx.amount === 0);
    assert.equal(zeroRefunds.length, 2);
    assert.ok(zeroRefunds.some((tx) => tx.notes === '更正为零元对账备注'));
    assert.ok(zeroRefunds.some((tx) => (tx.screenshotUrls || []).length === 1));
  });
});

test('Partial refund offset writes linked Initial and Refund using sign-in email and plan, not Account ID', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const oldCreated = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        name: '旧单客户',
        email: 'old-partial@example.com',
        companyReceivedAmount: 270,
        deliveryEmail: 'razelasares@gmail.com',
        plan: 'Claude',
        planDetail: 'Pro',
      })
    );
    assert.equal(oldCreated.res.status, 201);
    const oldOrder = oldCreated.json.record;

    const newCreated = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        name: '新单客户',
        email: 'new-partial@example.com',
        price: 320,
        companyReceivedAmount: 250,
        deliveryEmail: 'new.claude@gmail.com',
        plan: 'Claude',
        planDetail: 'Max',
        refundOffset: {
          sourceOrderId: oldOrder.id,
          offsetAmount: 210,
          cashPaidAmount: 40,
        },
      })
    );
    assert.equal(newCreated.res.status, 201);
    const newOrder = newCreated.json.record;

    const oldTx = await listOrderTx(baseUrl, cookie, oldOrder.id);
    const newTx = await listOrderTx(baseUrl, cookie, newOrder.id);
    const refund = oldTx.transactions.find((tx) => tx.type === 'Refund');
    const initial = newTx.transactions.find((tx) => tx.type === 'Initial');
    assert.ok(refund);
    assert.ok(initial);
    assert.equal(refund.amount, 210);
    assert.equal(refund.orderId, oldOrder.id);
    assert.equal(initial.amount, 250);
    assert.equal(oldTx.netReceived, 60);
    assert.equal(newTx.netReceived, 250);
    assert.match(refund.notes, /razelasares@gmail.com|new\.claude@gmail\.com/);
    assert.match(refund.notes, /Claude Max/);
    assert.match(initial.notes, /razelasares@gmail\.com/);
    assert.match(initial.notes, /Claude Pro/);
    assert.match(initial.notes, /退款抵扣 ¥210/);
    assert.match(initial.notes, /实付 ¥40/);
    assert.doesNotMatch(refund.notes, /C0004|Account ID|账号 ID/);
    assert.doesNotMatch(initial.notes, /C0004|Account ID|账号 ID/);
    assert.ok((refund.screenshotUrls || []).length >= 1);
    assert.equal(refund.screenshotUrls[0], newOrder.paymentScreenshot);
  });
});

test('Full refund offset records cash paid 0 and keeps both ledgers balanced', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const oldCreated = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'old-full@example.com',
        companyReceivedAmount: 270,
        deliveryEmail: 'full.old@gmail.com',
      })
    );
    const oldOrder = oldCreated.json.record;
    const newCreated = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'new-full@example.com',
        companyReceivedAmount: 250,
        deliveryEmail: 'full.new@gmail.com',
        planDetail: 'Max',
        refundOffset: {
          sourceOrderId: oldOrder.id,
          offsetAmount: 250,
          cashPaidAmount: 0,
        },
      })
    );
    assert.equal(newCreated.res.status, 201);
    const newOrder = newCreated.json.record;
    const oldTx = await listOrderTx(baseUrl, cookie, oldOrder.id);
    const newTx = await listOrderTx(baseUrl, cookie, newOrder.id);
    assert.equal(oldTx.transactions.find((tx) => tx.type === 'Refund').amount, 250);
    assert.equal(newTx.transactions.find((tx) => tx.type === 'Initial').amount, 250);
    assert.equal(oldTx.netReceived, 20);
    assert.match(newTx.transactions[0].notes, /实付 ¥0/);
  });
});

test('Same sign-in email with Claude and ChatGPT offsets only the chosen Order ID', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const sharedEmail = 'multi.provider@gmail.com';
    const claude = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        name: '同邮箱客户',
        email: 'multi-customer@example.com',
        companyReceivedAmount: 270,
        deliveryEmail: sharedEmail,
        plan: 'Claude',
        planDetail: 'Pro',
      })
    );
    const chatgpt = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        name: '同邮箱客户',
        email: 'multi-customer@example.com',
        companyReceivedAmount: 180,
        deliveryEmail: sharedEmail,
        plan: 'ChatGPT',
        planDetail: 'Plus',
      })
    );
    assert.equal(claude.res.status, 201);
    assert.equal(chatgpt.res.status, 201);
    const claudeOrder = claude.json.record;
    const chatgptOrder = chatgpt.json.record;
    assert.notEqual(claudeOrder.id, chatgptOrder.id);

    const created = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        name: '新购客户',
        email: 'multi-new@example.com',
        companyReceivedAmount: 200,
        deliveryEmail: 'gemini.new@gmail.com',
        plan: 'Gemini',
        planDetail: 'Pro',
        refundOffset: {
          sourceOrderId: chatgptOrder.id,
          offsetAmount: 150,
          cashPaidAmount: 50,
        },
      })
    );
    assert.equal(created.res.status, 201);

    const claudeTx = await listOrderTx(baseUrl, cookie, claudeOrder.id);
    const chatgptTx = await listOrderTx(baseUrl, cookie, chatgptOrder.id);
    assert.equal(claudeTx.transactions.filter((tx) => tx.type === 'Refund').length, 0);
    assert.equal(claudeTx.netReceived, 270);
    const refund = chatgptTx.transactions.find((tx) => tx.type === 'Refund');
    assert.equal(refund.amount, 150);
    assert.equal(refund.orderId, chatgptOrder.id);
    assert.match(refund.notes, /gemini\.new@gmail\.com/);
    assert.match(refund.notes, /Gemini Pro/);
    const newTx = await listOrderTx(baseUrl, cookie, created.json.record.id);
    assert.match(newTx.transactions[0].notes, /multi\.provider@gmail\.com/);
    assert.match(newTx.transactions[0].notes, /ChatGPT Plus/);
    assert.doesNotMatch(newTx.transactions[0].notes, /Claude Pro/);
  });
});

test('Refund offset rejects non-positive offset, excess remaining net, duplicate overflow, and cash identity mismatch', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const oldCreated = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'old-reject@example.com',
        companyReceivedAmount: 270,
        deliveryEmail: 'reject.old@gmail.com',
      })
    );
    const oldOrder = oldCreated.json.record;

    const zeroOffset = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'reject-zero@example.com',
        companyReceivedAmount: 250,
        refundOffset: { sourceOrderId: oldOrder.id, offsetAmount: 0, cashPaidAmount: 250 },
      })
    );
    assert.equal(zeroOffset.res.status, 400);

    const negativeCash = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'reject-cash@example.com',
        companyReceivedAmount: 250,
        refundOffset: { sourceOrderId: oldOrder.id, offsetAmount: 260, cashPaidAmount: -10 },
      })
    );
    assert.equal(negativeCash.res.status, 400);

    const overRemaining = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'reject-over@example.com',
        companyReceivedAmount: 300,
        refundOffset: { sourceOrderId: oldOrder.id, offsetAmount: 280, cashPaidAmount: 20 },
      })
    );
    assert.equal(overRemaining.res.status, 400);

    const mismatch = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'reject-mismatch@example.com',
        companyReceivedAmount: 250,
        refundOffset: { sourceOrderId: oldOrder.id, offsetAmount: 210, cashPaidAmount: 10 },
      })
    );
    assert.equal(mismatch.res.status, 400);

    const first = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'reject-first@example.com',
        companyReceivedAmount: 200,
        deliveryEmail: 'reject.first@gmail.com',
        refundOffset: { sourceOrderId: oldOrder.id, offsetAmount: 180, cashPaidAmount: 20 },
      })
    );
    assert.equal(first.res.status, 201);
    const leftover = await listOrderTx(baseUrl, cookie, oldOrder.id);
    assert.equal(leftover.netReceived, 90);

    const duplicate = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'reject-dup@example.com',
        companyReceivedAmount: 120,
        refundOffset: { sourceOrderId: oldOrder.id, offsetAmount: 100, cashPaidAmount: 20 },
      })
    );
    assert.equal(duplicate.res.status, 400);
    const afterDup = await listOrderTx(baseUrl, cookie, oldOrder.id);
    assert.equal(afterDup.netReceived, 90);
    assert.equal(afterDup.transactions.filter((tx) => tx.type === 'Refund').length, 1);
  });
});

test('Refund offset rolls back the first transaction when the second ledger write fails', async () => {
  const { dir, file } = createTempDbPath();
  const inner = createStore({
    storageMode: 'local',
    localFilePath: file,
    seedDemo: false,
  });
  let addCount = 0;
  const store = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'addTransaction') {
        return async (tx) => {
          addCount += 1;
          if (addCount === 3) {
            throw Object.assign(new Error('simulated second write failure'), { statusCode: 500 });
          }
          return target.addTransaction(tx);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const screenshotDir = path.join(dir, 'screenshots');
  const { server } = createApp({
    adminAccounts: 'sir1:pass111',
    sessionSecret: 'unit-test-secret',
    screenshotDir,
    store,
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

    const oldCreated = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'old-rollback@example.com',
        companyReceivedAmount: 270,
        deliveryEmail: 'rollback.old@gmail.com',
      })
    );
    assert.equal(oldCreated.res.status, 201);
    const oldOrder = oldCreated.json.record;
    assert.equal(addCount, 1);

    const failed = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        email: 'new-rollback@example.com',
        companyReceivedAmount: 250,
        deliveryEmail: 'rollback.new@gmail.com',
        refundOffset: {
          sourceOrderId: oldOrder.id,
          offsetAmount: 210,
          cashPaidAmount: 40,
        },
      })
    );
    assert.equal(failed.res.status, 500);

    const recordsRes = await fetch(`${baseUrl}/api/records`, { headers: { Cookie: cookie } });
    const recordsBody = await recordsRes.json();
    assert.equal(recordsBody.records.length, 1);
    assert.equal(recordsBody.records[0].id, oldOrder.id);

    const oldTx = await listOrderTx(baseUrl, cookie, oldOrder.id);
    assert.equal(oldTx.transactions.filter((tx) => tx.type === 'Refund').length, 0);
    assert.equal(oldTx.netReceived, 270);

    const allTx = await fetch(`${baseUrl}/api/transactions`, { headers: { Cookie: cookie } });
    const allTxBody = await allTx.json();
    assert.equal(allTxBody.transactions.length, 1);
    assert.equal(allTxBody.transactions[0].type, 'Initial');
    assert.equal(allTxBody.transactions[0].orderId, oldOrder.id);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
