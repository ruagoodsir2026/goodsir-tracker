const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const gsSrc = fs.readFileSync(
  path.join(__dirname, '..', 'google-apps-script', 'Code.gs'),
  'utf8'
);

function makeSheet(initial = {}) {
  const cells = new Map();
  const set = (row, col, value) => {
    if (!cells.has(row)) cells.set(row, new Map());
    cells.get(row).set(col, value);
  };
  set(1, 1, 'ID');
  set(1, 2, 'Name/称号');
  for (const [row, values] of Object.entries(initial)) {
    for (const [col, value] of Object.entries(values)) set(Number(row), Number(col), value);
  }
  const reads = [];
  const writes = [];
  const sheet = {
    cells,
    reads,
    writes,
    getLastRow() {
      return Math.max(0, ...cells.keys());
    },
    getRange(row, col, numRows, numCols) {
      assert.ok(row >= 1 && numRows >= 1 && numCols >= 1);
      return {
        getValues() {
          reads.push([row, col, numRows, numCols]);
          return Array.from({ length: numRows }, (_, i) =>
            Array.from({ length: numCols }, (_, j) => {
              const value = cells.get(row + i)?.get(col + j);
              return value === undefined ? '' : value;
            })
          );
        },
        setNumberFormats() {},
        setValues(values) {
          writes.push([row, col]);
          values[0].forEach((value, j) => set(row, col + j, value));
        },
      };
    },
  };
  return sheet;
}

function load(sheet) {
  const context = { console };
  vm.createContext(context);
  vm.runInContext(gsSrc, context);
  context.ensureRecordsSheet = () => sheet;
  return context;
}

function formulaSheet(extra = {}) {
  const rows = {};
  for (let row = 2; row <= 6; row++) rows[row] = { 1: 'ORDER-' + row, 2: 'Customer ' + row };
  for (let row = 7; row <= 997; row++) {
    rows[row] = { 20: '', 21: '', 22: '', 23: '', 26: '' };
  }
  Object.assign(rows, extra);
  return makeSheet(rows);
}

test('findNextRecordRow ignores trailing ARRAYFORMULA empty strings and returns row 7', () => {
  const sheet = formulaSheet({ 997: { 1: '   ', 2: null, 20: '', 26: '' } });
  sheet.cells.get(8).set(1, '');
  assert.equal(sheet.getLastRow(), 997);
  const ctx = load(sheet);
  assert.equal(ctx.findNextRecordRow(sheet), 7);
  assert.deepEqual(sheet.reads, [[2, 1, 996, 2]]);
});

test('createRecordRow writes consecutive orders directly after existing records without touching T:Z', () => {
  const sheet = formulaSheet({ 7: { 20: 'formula-T', 26: 'formula-Z' } });
  const ctx = load(sheet);
  ctx.createRecordRow({ id: 'NEW-1', name: 'First' });
  ctx.createRecordRow({ id: 'NEW-2', name: 'Second' });
  assert.deepEqual(sheet.writes, [[7, 1], [7, 27], [8, 1], [8, 27]]);
  assert.equal(sheet.cells.get(7).get(1), 'NEW-1');
  assert.equal(sheet.cells.get(8).get(1), 'NEW-2');
  assert.equal(sheet.cells.get(7).get(20), 'formula-T');
  assert.equal(sheet.cells.get(7).get(26), 'formula-Z');
  assert.equal(sheet.cells.get(6).get(1), 'ORDER-6');
});

test('findNextRecordRow returns row 2 when there are no records', () => {
  for (const lastRow of [0, 1]) {
    const sheet = makeSheet();
    sheet.getLastRow = () => lastRow;
    assert.equal(load(sheet).findNextRecordRow(sheet), 2);
    assert.equal(sheet.reads.length, 0);
  }
  const onlyFormulas = makeSheet({ 997: { 20: '', 26: '' } });
  assert.equal(load(onlyFormulas).findNextRecordRow(onlyFormulas), 2);
});

test('findNextRecordRow preserves partial rows and records after internal gaps', () => {
  const partial = formulaSheet({ 7: { 1: '', 2: 'Partial manual entry' } });
  assert.equal(load(partial).findNextRecordRow(partial), 8);

  const gap = formulaSheet({ 4: { 1: '', 2: '' }, 20: { 1: 'ORDER-20' } });
  assert.equal(load(gap).findNextRecordRow(gap), 21);

  const numeric = makeSheet({ 3: { 1: 0 } });
  assert.equal(load(numeric).findNextRecordRow(numeric), 4);
});
