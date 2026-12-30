const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../server');
const { createStore } = require('../lib/storeFactory');
const {
  validateShutdownRefund,
  hasRefundTransaction,
  formatNoRefundNotes,
} = require('../lib/transactions');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodsir-shutdown-'));
  return { dir, file: path.join(dir, 'records.json') };
}

function paidOrder(overrides = {}) {
  return {
    name: '关停客户',
    email: 'shutdown@example.com',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 340,
    companyReceivedAmount: 270,
    currency: 'CNY',
    paid: '是',
    delivered: '是',
    deliveryEmail: 'shutdown.signin@gmail.com',
    accountStatus: 'ON',
    startDate: '09/12/2026',
    nextRenewalDate: '09/01/2027',
    warrantyTier: 'Yes',
    paymentScreenshotData: TINY_PNG_BASE64,
    paymentScreenshotMime: 'image/png',
    ...overrides,
  };
}

function editPayload(record, overrides = {}) {
  return {
    name: record.name,
    email: record.email,
    wechat: record.wechat || '',
    telegram: record.telegram || '',
    phone: record.phone || '',
    plan: record.plan,
    planDetail: record.planDetail,
    price: record.price,
    currency: record.currency,
    paid: record.paid,
    delivered: record.delivered,
    deliveryEmail: record.deliveryEmail,
    accountStatus: record.accountStatus,
    startDate: record.startDate,
    nextRenewalDate: record.nextRenewalDate,
    warrantyTier: record.warrantyTier,
    expectedUpdatedAt: record.updatedAt,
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

async function updateRecord(baseUrl, cookie, id, body) {
  const res = await fetch(`${baseUrl}/api/records/${encodeURIComponent(id)}`, {
    method: 'PUT',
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

test('Shutdown refund helpers reject missing payload and format ¥0 notes', () => {
  const existing = {
    id: 'GS-1',
    paid: '是',
    accountStatus: 'ON',
    currency: 'CNY',
    plan: 'Claude',
    planDetail: 'Pro',
    price: 270,
  };
  const missing = validateShutdownRefund({
    existing,
    next: { ...existing, accountStatus: 'OFF' },
    shutdownRefund: null,
    transactions: [
      {
        id: 'TX-1',
        orderId: 'GS-1',
        type: 'Initial',
        amount: 270,
        transactionDate: '2026-12-09',
      },
    ],
  });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /请登记退款或选择无需退款原因/);

  const noRefund = validateShutdownRefund({
    existing,
    next: { ...existing, accountStatus: 'OFF' },
    shutdownRefund: { mode: 'no_refund', reason: '到期未续费', notes: '客户确认不续' },
    transactions: [
      {
        id: 'TX-1',
        orderId: 'GS-1',
        type: 'Initial',
        amount: 270,
        transactionDate: '2026-12-09',
      },
    ],
  });
  assert.equal(noRefund.ok, true);
  assert.equal(noRefund.data.amount, 0);
  assert.equal(noRefund.data.notes, '关停无需退款：到期未续费；客户确认不续');
  assert.equal(formatNoRefundNotes('无质保', ''), '关停无需退款：无质保');
  assert.equal(hasRefundTransaction([{ orderId: 'GS-1', type: 'Refund', amount: 0 }], 'GS-1'), true);
});

test('Paid order ON → OFF with no prior refund and no shutdownRefund is rejected', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(baseUrl, cookie, paidOrder());
    assert.equal(created.res.status, 201);
    const order = created.json.record;

    const rejected = await updateRecord(
      baseUrl,
      cookie,
      order.id,
      editPayload(order, { accountStatus: 'OFF' })
    );
    assert.equal(rejected.res.status, 400);
    assert.match(rejected.json.message, /请登记退款或选择无需退款原因/);

    const listed = await fetch(`${baseUrl}/api/records`, { headers: { Cookie: cookie } });
    const records = (await listed.json()).records;
    assert.equal(records[0].accountStatus, 'ON');
    const tx = await listOrderTx(baseUrl, cookie, order.id);
    assert.equal(tx.transactions.filter((item) => item.type === 'Refund').length, 0);
  });
});

test('Paid order ON → OFF with mode refund records a Refund and flips the order OFF', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(
      baseUrl,
      cookie,
      paidOrder({ deliveryEmail: 'refund.mode@gmail.com' })
    );
    assert.equal(created.res.status, 201);
    const order = created.json.record;

    const updated = await updateRecord(
      baseUrl,
      cookie,
      order.id,
      editPayload(order, {
        accountStatus: 'OFF',
        shutdownRefund: {
          mode: 'refund',
          amount: 80,
          transactionDate: '2026-12-28',
          notes: '质保期内按比例退款',
        },
      })
    );
    assert.equal(updated.res.status, 200);
    assert.equal(updated.json.record.accountStatus, 'OFF');

    const tx = await listOrderTx(baseUrl, cookie, order.id);
    const refunds = tx.transactions.filter((item) => item.type === 'Refund');
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].amount, 80);
    assert.equal(refunds[0].transactionDate, '2026-12-28');
    assert.equal(refunds[0].notes, '质保期内按比例退款');
    assert.equal(refunds[0].deliveryEmail, 'refund.mode@gmail.com');
    assert.equal(tx.netReceived, 190);
  });
});

test('Paid order ON → OFF with mode no_refund records a ¥0 Refund with the reason note', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(
      baseUrl,
      cookie,
      paidOrder({ deliveryEmail: 'norefund.mode@gmail.com' })
    );
    assert.equal(created.res.status, 201);
    const order = created.json.record;

    const updated = await updateRecord(
      baseUrl,
      cookie,
      order.id,
      editPayload(order, {
        accountStatus: 'OFF',
        shutdownRefund: {
          mode: 'no_refund',
          reason: '到期未续费',
          transactionDate: '2026-12-30',
        },
      })
    );
    assert.equal(updated.res.status, 200);
    assert.equal(updated.json.record.accountStatus, 'OFF');

    const tx = await listOrderTx(baseUrl, cookie, order.id);
    const refunds = tx.transactions.filter((item) => item.type === 'Refund');
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].amount, 0);
    assert.equal(refunds[0].notes, '关停无需退款：到期未续费');
    assert.equal(tx.summaries[order.id].hasRefundTransaction, true);
  });
});

test('Paid order ON → OFF is allowed without shutdownRefund when a Refund already exists', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(
      baseUrl,
      cookie,
      paidOrder({ deliveryEmail: 'already.refund@gmail.com' })
    );
    assert.equal(created.res.status, 201);
    const order = created.json.record;

    const prior = await fetch(`${baseUrl}/api/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        orderId: order.id,
        type: 'Refund',
        amount: 40,
        currency: 'CNY',
        transactionDate: '2026-12-20',
        notes: '先登记过退款',
      }),
    });
    assert.equal(prior.status, 201);

    const updated = await updateRecord(
      baseUrl,
      cookie,
      order.id,
      editPayload(order, { accountStatus: 'OFF' })
    );
    assert.equal(updated.res.status, 200);
    assert.equal(updated.json.record.accountStatus, 'OFF');

    const tx = await listOrderTx(baseUrl, cookie, order.id);
    assert.equal(tx.transactions.filter((item) => item.type === 'Refund').length, 1);
    assert.equal(tx.transactions.find((item) => item.type === 'Refund').amount, 40);
  });
});

test('Already OFF order can be edited without shutdownRefund', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        accountStatus: 'OFF',
        deliveryEmail: 'already.off@gmail.com',
      })
    );
    assert.equal(created.res.status, 201);
    const order = created.json.record;
    assert.equal(order.accountStatus, 'OFF');

    const updated = await updateRecord(
      baseUrl,
      cookie,
      order.id,
      editPayload(order, { name: '关停客户改名', accountStatus: 'OFF' })
    );
    assert.equal(updated.res.status, 200);
    assert.equal(updated.json.record.accountStatus, 'OFF');
    assert.equal(updated.json.record.name, '关停客户改名');

    const tx = await listOrderTx(baseUrl, cookie, order.id);
    assert.equal(tx.transactions.filter((item) => item.type === 'Refund').length, 0);
  });
});

test('Unpaid order ON → OFF is allowed without shutdownRefund', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(
      baseUrl,
      cookie,
      paidOrder({
        paid: '否',
        paymentScreenshotData: undefined,
        paymentScreenshotMime: undefined,
        deliveryEmail: 'unpaid.off@gmail.com',
      })
    );
    assert.equal(created.res.status, 201);
    const order = created.json.record;
    assert.equal(order.paid, '否');

    const updated = await updateRecord(
      baseUrl,
      cookie,
      order.id,
      editPayload(order, { accountStatus: 'OFF' })
    );
    assert.equal(updated.res.status, 200);
    assert.equal(updated.json.record.accountStatus, 'OFF');

    const tx = await listOrderTx(baseUrl, cookie, order.id);
    assert.equal((tx.transactions || []).filter((item) => item.type === 'Refund').length, 0);
  });
});

test('Shutdown refund amount cannot exceed remaining refundable net', async () => {
  await withServer(async ({ baseUrl, cookie }) => {
    const created = await createRecord(
      baseUrl,
      cookie,
      paidOrder({ deliveryEmail: 'over.refund@gmail.com' })
    );
    const order = created.json.record;
    const rejected = await updateRecord(
      baseUrl,
      cookie,
      order.id,
      editPayload(order, {
        accountStatus: 'OFF',
        shutdownRefund: {
          mode: 'refund',
          amount: 999,
          transactionDate: '2026-12-28',
          notes: '超额退款',
        },
      })
    );
    assert.equal(rejected.res.status, 400);
    assert.match(rejected.json.message, /不能超过当前可退余额/);

    const listed = await fetch(`${baseUrl}/api/records`, { headers: { Cookie: cookie } });
    assert.equal((await listed.json()).records[0].accountStatus, 'ON');
  });
});

test('Shutdown rolls back account status when the Refund transaction write fails', async () => {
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
          if (tx && tx.type === 'Refund') {
            throw Object.assign(new Error('simulated refund write failure'), { statusCode: 500 });
          }
          return target.addTransaction(tx);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  await withServer(
    async ({ baseUrl, cookie }) => {
      const created = await createRecord(
        baseUrl,
        cookie,
        paidOrder({ deliveryEmail: 'rollback.off@gmail.com' })
      );
      assert.equal(created.res.status, 201);
      const order = created.json.record;
      assert.equal(addCount, 1);

      const failed = await updateRecord(
        baseUrl,
        cookie,
        order.id,
        editPayload(order, {
          accountStatus: 'OFF',
          shutdownRefund: {
            mode: 'refund',
            amount: 50,
            transactionDate: '2026-12-28',
            notes: '回滚测试',
          },
        })
      );
      assert.equal(failed.res.status, 500);

      const listed = await fetch(`${baseUrl}/api/records`, { headers: { Cookie: cookie } });
      const records = (await listed.json()).records;
      assert.equal(records[0].accountStatus, 'ON');
      const tx = await listOrderTx(baseUrl, cookie, order.id);
      assert.equal(tx.transactions.filter((item) => item.type === 'Refund').length, 0);
    },
    { store }
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
