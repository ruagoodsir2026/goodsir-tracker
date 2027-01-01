const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const OS = require('../public/js/order-status.js');

const TODAY = '2027-01-01';

test('isOrderOverdueUnpaid: ON with renewal before today is overdue', () => {
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'ON', nextRenewalDate: '31/12/2026' }, TODAY), true);
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'on', nextRenewalDate: '2026-12-31' }, TODAY), true);
});

test('isOrderOverdueUnpaid: ON due today or later is not overdue', () => {
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'ON', nextRenewalDate: '01/01/2027' }, TODAY), false);
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'ON', nextRenewalDate: '15/01/2027' }, TODAY), false);
});

test('isOrderOverdueUnpaid: OFF past due is not overdue; 0/blank/invalid dates ignored', () => {
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'OFF', nextRenewalDate: '01/12/2026' }, TODAY), false);
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: '', nextRenewalDate: '01/12/2026' }, TODAY), false);
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'ON', nextRenewalDate: '0' }, TODAY), false);
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'ON', nextRenewalDate: '' }, TODAY), false);
  assert.equal(OS.isOrderOverdueUnpaid({ accountStatus: 'ON', nextRenewalDate: '31/02/2026' }, TODAY), false);
});

test('getEffectivePaidStatus', () => {
  assert.equal(OS.getEffectivePaidStatus({ paid: '是', accountStatus: 'ON', nextRenewalDate: '31/12/2026' }, TODAY), '否');
  assert.equal(OS.getEffectivePaidStatus({ paid: '是', accountStatus: 'ON', nextRenewalDate: '01/01/2027' }, TODAY), '是');
  assert.equal(OS.getEffectivePaidStatus({ paid: '是', accountStatus: 'ON', nextRenewalDate: '01/02/2027' }, TODAY), '是');
  assert.equal(OS.getEffectivePaidStatus({ paid: '是', accountStatus: 'OFF', nextRenewalDate: '01/12/2026' }, TODAY), '是');
  assert.equal(OS.getEffectivePaidStatus({ paid: '否', accountStatus: 'ON', nextRenewalDate: '01/02/2027' }, TODAY), '否');
  // Renewed: next renewal moved to the future -> paid again
  assert.equal(OS.getEffectivePaidStatus({ paid: '是', accountStatus: 'ON', nextRenewalDate: '31/01/2027' }, TODAY), '是');
});

test('computeActiveOnDelta uses yesterday snapshot when present', () => {
  const records = [
    { accountStatus: 'ON', createdAt: '2026-12-20T02:00:00.000Z' },
    { accountStatus: 'ON', createdAt: '2027-01-01T02:00:00.000Z' },
    { accountStatus: 'OFF', createdAt: '2026-12-01T02:00:00.000Z' },
  ];
  const res = OS.computeActiveOnDelta(records, TODAY, { '2026-12-31': 5 });
  assert.equal(res.currentOn, 2);
  assert.equal(res.yesterdayOn, 5);
  assert.equal(res.delta, -3);
  assert.equal(res.source, 'snapshot');
  assert.equal(res.label, '较昨日 -3');
});

test('computeActiveOnDelta falls back to timestamp estimate', () => {
  const records = [
    // existed and ON
    { accountStatus: 'ON', createdAt: '2026-12-20T02:00:00.000Z', updatedAt: '2026-12-20T02:00:00.000Z' },
    { accountStatus: 'ON', createdAt: '21/12/2026', updatedAt: '21/12/2026' },
    // created today ON -> not counted yesterday
    { accountStatus: 'ON', createdAt: '2027-01-01T03:00:00.000Z', updatedAt: '2027-01-01T03:00:00.000Z' },
    // created earlier, turned OFF today -> was ON yesterday
    { accountStatus: 'OFF', createdAt: '2026-12-10T03:00:00.000Z', updatedAt: '2027-01-01T04:00:00.000Z' },
    // OFF earlier -> not ON yesterday
    { accountStatus: 'OFF', createdAt: '2026-12-10T03:00:00.000Z', updatedAt: '2026-12-15T04:00:00.000Z' },
    // created today and OFF -> irrelevant
    { accountStatus: 'OFF', createdAt: '2027-01-01T03:00:00.000Z', updatedAt: '2027-01-01T03:00:00.000Z' },
  ];
  const res = OS.computeActiveOnDelta(records, TODAY, {});
  assert.equal(res.currentOn, 3);
  assert.equal(res.yesterdayOn, 3); // 3 - 1 + 1
  assert.equal(res.delta, 0);
  assert.equal(res.source, 'estimate');
  assert.equal(res.label, '较昨日 持平');

  const up = OS.computeActiveOnDelta(records.slice(0, 3), TODAY, null);
  assert.equal(up.yesterdayOn, 2);
  assert.equal(up.delta, 1);
  assert.equal(up.label, '较昨日 +1');
});

test('computeActiveOnDelta: UTC timestamps map to Hong Kong calendar day', () => {
  // 2026-12-31T17:30Z == 2027-01-01 01:30 HKT -> created today
  const records = [{ accountStatus: 'ON', createdAt: '2026-12-31T17:30:00.000Z' }];
  const res = OS.computeActiveOnDelta(records, TODAY, {});
  assert.equal(res.yesterdayOn, 0);
  assert.equal(res.delta, 1);
  assert.equal(OS.timestampToHkYmd('2026-12-31T15:30:00.000Z'), '2026-12-31');
});

test('date conversion DD/MM/YYYY <-> YYYY-MM-DD', () => {
  assert.equal(OS.sheetDateToInputValue('28/12/2026'), '2026-12-28');
  assert.equal(OS.sheetDateToInputValue('2026-12-28'), '2026-12-28');
  assert.equal(OS.sheetDateToInputValue('0'), '');
  assert.equal(OS.sheetDateToInputValue(''), '');
  assert.equal(OS.sheetDateToInputValue(undefined), '');
  assert.equal(OS.inputValueToSheetDate('2026-12-28'), '28/12/2026');
  assert.equal(OS.inputValueToSheetDate('28/12/2026'), '28/12/2026');
  assert.equal(OS.inputValueToSheetDate(''), '0');
  assert.equal(OS.inputValueToSheetDate('', ''), '');
  assert.equal(OS.inputValueToSheetDate(null), '0');
});

test('markup: date fields are native date inputs and date 填 0 buttons removed', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  for (const id of ['reg-startDate', 'reg-nextRenewalDate', 'edit-startDate', 'edit-nextRenewalDate', 'tx-sync-renewal']) {
    const m = new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html);
    assert.ok(m, id);
    assert.match(m[0], /type="date"/, id);
  }
  for (const id of ['reg-startDate', 'reg-nextRenewalDate', 'edit-startDate', 'edit-nextRenewalDate']) {
    assert.doesNotMatch(html, new RegExp(`data-set-target="${id}" data-set-value="0"`), id);
  }
  assert.match(html, /data-set-target="reg-price" data-set-value="0"/);
  assert.match(html, /data-set-today="reg-startDate"/);
  assert.match(html, /data-plus-month-for="edit-nextRenewalDate"/);
  assert.match(html, /id="kpi-unpaid-card"/);
  assert.match(html, /活跃账号 \(ON\)/);
  assert.match(html, /order-status\.js\?v=27/);
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  assert.match(sw, /goodsir-tracker-v27/);
  assert.match(sw, /skipWaiting/);
  assert.match(sw, /clients\.claim/);
});
