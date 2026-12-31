const crypto = require('node:crypto');
const { SHEET_HEADERS, SHEET_EXTRA_HEADERS, ADMIN_SHEET_HEADERS } = require('./validation');
const { generateRecordId, createConflictError } = require('./localStore');
const { PRICING_SHEET_NAME, parsePricingSheetValues } = require('./pricing');
const {
  TRANSACTIONS_SHEET_NAME,
  TRANSACTION_HEADERS,
  generateTransactionId,
  transactionToRow,
  rowToTransaction,
  normalizeTransactionScreenshots,
} = require('./transactions');

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const ADMINS_CACHE_TTL_MS = 15 * 1000;

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function normalizePrivateKey(rawKey) {
  if (!rawKey) return '';
  return rawKey.replace(/\\n/g, '\n').trim();
}

function rowToRecord(row, extraRow = [], accountId = '') {
  const [
    id = '',
    name = '',
    email = '',
    wechat = '',
    telegram = '',
    phone = '',
    plan = 'TBD',
    planDetail = '',
    price = '0',
    currency = 'CNY',
    paid = '否',
    delivered = '否',
    deliveryEmail = '',
    accountStatus = '',
    startDate = '0',
    nextRenewalDate = '0',
    createdAt = '',
    updatedAt = '',
    updatedBy = '',
  ] = row;

  const numPrice = Number(price);
  return {
    id: String(id).trim(),
    name: String(name),
    email: String(email),
    wechat: String(wechat),
    telegram: String(telegram),
    phone: String(phone),
    plan: String(plan),
    planDetail: String(planDetail),
    price: Number.isFinite(numPrice) ? numPrice : 0,
    currency: String(currency),
    paid: String(paid),
    delivered: String(delivered),
    deliveryEmail: String(deliveryEmail),
    accountStatus: String(accountStatus),
    startDate: String(startDate || '0'),
    nextRenewalDate: String(nextRenewalDate || '0'),
    createdAt: String(createdAt),
    updatedAt: String(updatedAt),
    updatedBy: String(updatedBy),
    warrantyTier: String(extraRow[0] || '').trim(),
    paymentScreenshot: String(extraRow[1] || '').trim(),
    accountId: String(accountId || '').trim(),
  };
}

function recordToRow(record) {
  return [
    record.id,
    record.name,
    record.email || '',
    record.wechat,
    record.telegram || '',
    record.phone,
    record.plan,
    record.planDetail || '',
    record.price,
    record.currency,
    record.paid,
    record.delivered,
    record.deliveryEmail || '',
    record.accountStatus || '',
    record.startDate,
    record.nextRenewalDate || '0',
    record.createdAt,
    record.updatedAt,
    record.updatedBy || '',
  ];
}

function recordToExtraRow(record) {
  return [record.warrantyTier || '', record.paymentScreenshot || ''];
}

function parseAppendedRowNumber(updatedRange) {
  const match = /![A-Z]+(\d+)(?::[A-Z]+(\d+))?$/i.exec(String(updatedRange || ''));
  if (!match) return 0;
  return Number(match[1]) || 0;
}

function rowToAdmin(row) {
  const [username = '', passwordHash = '', createdBy = '', createdAt = ''] = row;
  return {
    username: String(username).trim(),
    passwordHash: String(passwordHash).trim(),
    createdBy: String(createdBy).trim(),
    createdAt: String(createdAt).trim(),
  };
}

/**
 * Zero-dependency Google Sheets API v4 Store using Service Account JWT (RS256).
 * Includes:
 * - Serialized write queue (mutex) to prevent row-shift races on concurrent updates/deletes
 * - Optimistic concurrency conflict check (expectedUpdatedAt -> HTTP 409)
 * - Operator tracking (Column M: 最后操作人)
 * - Dynamic admin accounts stored in a sibling tab (GoodSirAdmins)
 */
class GoogleSheetsStore {
  constructor({ spreadsheetId, sheetName, adminSheetName, clientEmail, privateKey }) {
    this.mode = 'sheets';
    this.spreadsheetId = spreadsheetId;
    this.sheetName = sheetName || 'GoodSirRecords';
    this.adminSheetName = adminSheetName || 'GoodSirAdmins';
    this.transactionsSheetName = TRANSACTIONS_SHEET_NAME;
    this.clientEmail = clientEmail;
    this.privateKey = normalizePrivateKey(privateKey);

    this._accessToken = null;
    this._tokenExpiry = 0;
    this._sheetNumericId = null;
    this._adminSheetNumericId = null;
    this._transactionsSheetNumericId = null;
    this._initialized = false;
    this._adminsInitialized = false;
    this._transactionsInitialized = false;

    // Serialized write mutex: guarantees all mutating Sheets operations run strictly in order
    this._writeQueue = Promise.resolve();

    // Short TTL cache for dynamic admins so auth checks stay fast
    this._adminsCache = null;
    this._adminsCacheAt = 0;
  }

  _enqueueWrite(fn) {
    const next = this._writeQueue.then(fn, fn);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async _getAccessToken() {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this._accessToken && nowSec < this._tokenExpiry - 60) {
      return this._accessToken;
    }

    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64UrlEncode(
      JSON.stringify({
        iss: this.clientEmail,
        scope: SHEETS_SCOPE,
        aud: GOOGLE_TOKEN_URL,
        iat: nowSec,
        exp: nowSec + 3600,
      })
    );
    const unsignedJwt = `${header}.${claims}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedJwt);
    signer.end();
    const signature = signer.sign(this.privateKey, 'base64url');
    const assertion = `${unsignedJwt}.${signature}`;

    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google OAuth token 换取失败 (${res.status}): ${errText}`);
    }

    const json = await res.json();
    this._accessToken = json.access_token;
    this._tokenExpiry = nowSec + Number(json.expires_in || 3600);
    return this._accessToken;
  }

  async _sheetsFetch(endpointPath, options = {}) {
    const token = await this._getAccessToken();
    const url = `${SHEETS_API_BASE}/${encodeURIComponent(this.spreadsheetId)}${endpointPath}`;
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google Sheets API 错误 (${res.status}): ${errText}`);
    }
    return res.json();
  }

  async _ensureTab(tabTitle, headers, lastColLetter) {
    const meta = await this._sheetsFetch('?fields=sheets.properties');
    const sheets = meta.sheets || [];
    const existing = sheets.find((s) => s.properties && s.properties.title === tabTitle);

    let numericId;
    if (existing) {
      numericId = existing.properties.sheetId;
    } else {
      const created = await this._sheetsFetch(':batchUpdate', {
        method: 'POST',
        body: JSON.stringify({
          requests: [{ addSheet: { properties: { title: tabTitle } } }],
        }),
      });
      numericId = created.replies[0].addSheet.properties.sheetId;
    }

    const range = encodeURIComponent(`'${tabTitle}'!A1:${lastColLetter}1`);
    const headerRes = await this._sheetsFetch(`/values/${range}`);
    const firstRow = (headerRes.values && headerRes.values[0]) || [];
    const headersMatch = headers.every((header, idx) => String(firstRow[idx] || '') === header);
    if (!headersMatch) {
      await this._sheetsFetch(`/values/${range}?valueInputOption=RAW`, {
        method: 'PUT',
        body: JSON.stringify({ values: [headers] }),
      });
    }

    return numericId;
  }

  async _ensureExtraHeaders() {
    const range = encodeURIComponent(`'${this.sheetName}'!AA1:AB1`);
    const headerRes = await this._sheetsFetch(`/values/${range}`);
    const firstRow = (headerRes.values && headerRes.values[0]) || [];
    if (
      firstRow[0] !== SHEET_EXTRA_HEADERS[0] ||
      firstRow[1] !== SHEET_EXTRA_HEADERS[1]
    ) {
      await this._sheetsFetch(`/values/${range}?valueInputOption=RAW`, {
        method: 'PUT',
        body: JSON.stringify({ values: [SHEET_EXTRA_HEADERS] }),
      });
    }
  }

  async _ensureSheetAndHeaders() {
    if (this._initialized && this._sheetNumericId !== null) return;
    this._sheetNumericId = await this._ensureTab(this.sheetName, SHEET_HEADERS, 'S');
    await this._ensureExtraHeaders();
    this._initialized = true;
  }

  async _ensureAdminSheetAndHeaders() {
    if (this._adminsInitialized && this._adminSheetNumericId !== null) return;
    this._adminSheetNumericId = await this._ensureTab(
      this.adminSheetName,
      ADMIN_SHEET_HEADERS,
      'D'
    );
    this._adminsInitialized = true;
  }

  async _ensureTransactionsSheetAndHeaders() {
    if (this._transactionsInitialized && this._transactionsSheetNumericId !== null) return;
    this._transactionsSheetNumericId = await this._ensureTab(
      this.transactionsSheetName,
      TRANSACTION_HEADERS,
      'N'
    );
    this._transactionsInitialized = true;
  }

  async _fetchAllRows() {
    await this._ensureSheetAndHeaders();
    const coreRange = encodeURIComponent(`'${this.sheetName}'!A2:S`);
    const extraRange = encodeURIComponent(`'${this.sheetName}'!AA2:AB`);
    const accountRange = encodeURIComponent(`'${this.sheetName}'!T2:T`);
    const [coreRes, extraRes, accountRes] = await Promise.all([
      this._sheetsFetch(`/values/${coreRange}?valueRenderOption=UNFORMATTED_VALUE`),
      this._sheetsFetch(`/values/${extraRange}?valueRenderOption=UNFORMATTED_VALUE`),
      this._sheetsFetch(`/values/${accountRange}?valueRenderOption=UNFORMATTED_VALUE`),
    ]);
    return {
      coreRows: coreRes.values || [],
      extraRows: extraRes.values || [],
      accountRows: accountRes.values || [],
    };
  }

  async _writeExtraColumns(sheetRowNumber, record) {
    const range = encodeURIComponent(
      `'${this.sheetName}'!AA${sheetRowNumber}:AB${sheetRowNumber}`
    );
    await this._sheetsFetch(`/values/${range}?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ values: [recordToExtraRow(record)] }),
    });
  }

  async getPricing() {
    const range = encodeURIComponent(`'${PRICING_SHEET_NAME}'!A1:Z`);
    let valuesRes;
    try {
      valuesRes = await this._sheetsFetch(`/values/${range}?valueRenderOption=FORMATTED_VALUE`);
    } catch (err) {
      const message = String(err && err.message ? err.message : err);
      if (/Unable to parse range|not found|400/i.test(message)) {
        throw Object.assign(
          new Error('未找到 Pricing 工作表。请确认 Google Sheet 中存在名为 Pricing 的标签页。'),
          { statusCode: 404 }
        );
      }
      throw err;
    }
    const parsed = parsePricingSheetValues(valuesRes.values || []);
    return {
      ok: true,
      source: 'sheets',
      sheetName: PRICING_SHEET_NAME,
      title: parsed.title,
      subtitle: parsed.subtitle,
      sections: parsed.sections,
      rows: parsed.rows,
      fetchedAt: new Date().toISOString(),
    };
  }

  async list() {
    const { coreRows, extraRows, accountRows } = await this._fetchAllRows();
    const records = [];
    for (let i = 0; i < coreRows.length; i++) {
      const row = coreRows[i];
      if (row && row[0]) {
        const accountId = accountRows[i] && accountRows[i][0] != null ? accountRows[i][0] : '';
        records.push(rowToRecord(row, extraRows[i] || [], accountId));
      }
    }
    return records;
  }

  async create(data, { actor = '' } = {}) {
    return this._enqueueWrite(async () => {
      await this._ensureSheetAndHeaders();
      const now = new Date().toISOString();
      const record = {
        id: generateRecordId(),
        ...data,
        warrantyTier: data.warrantyTier || '',
        paymentScreenshot: data.paymentScreenshot || '',
        createdAt: now,
        updatedAt: now,
        updatedBy: actor,
      };
      delete record.paymentScreenshotData;
      delete record.paymentScreenshotMime;
      delete record.paymentScreenshotFileName;
      delete record.companyReceivedAmount;
      delete record.refundOffset;
      delete record.shutdownRefund;
      const range = encodeURIComponent(`'${this.sheetName}'!A:S`);
      const appendRes = await this._sheetsFetch(
        `/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          body: JSON.stringify({ values: [recordToRow(record)] }),
        }
      );
      const sheetRowNumber = parseAppendedRowNumber(
        appendRes && appendRes.updates && appendRes.updates.updatedRange
      );
      if (sheetRowNumber >= 2) {
        await this._writeExtraColumns(sheetRowNumber, record);
      }
      return record;
    });
  }

  async update(id, data, { expectedUpdatedAt = null, actor = '' } = {}) {
    return this._enqueueWrite(async () => {
      const { coreRows, extraRows, accountRows } = await this._fetchAllRows();
      const idx = coreRows.findIndex((row) => row && String(row[0]).trim() === id);
      if (idx === -1) return null;

      const existing = rowToRecord(
        coreRows[idx],
        extraRows[idx] || [],
        accountRows[idx] && accountRows[idx][0] != null ? accountRows[idx][0] : ''
      );
      if (expectedUpdatedAt && existing.updatedAt && existing.updatedAt !== expectedUpdatedAt) {
        throw createConflictError(existing);
      }

      const updated = {
        ...existing,
        ...data,
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
        updatedBy: actor || existing.updatedBy || '',
        paymentScreenshot: data.paymentScreenshot || existing.paymentScreenshot || '',
      };
      delete updated.paymentScreenshotData;
      delete updated.paymentScreenshotMime;
      delete updated.paymentScreenshotFileName;
      delete updated.companyReceivedAmount;
      delete updated.refundOffset;
      delete updated.shutdownRefund;
      const sheetRowNumber = idx + 2; // Row 1 is headers
      const range = encodeURIComponent(`'${this.sheetName}'!A${sheetRowNumber}:S${sheetRowNumber}`);
      await this._sheetsFetch(`/values/${range}?valueInputOption=RAW`, {
        method: 'PUT',
        body: JSON.stringify({ values: [recordToRow(updated)] }),
      });
      await this._writeExtraColumns(sheetRowNumber, updated);
      return updated;
    });
  }

  async remove(id) {
    return this._enqueueWrite(async () => {
      const { coreRows } = await this._fetchAllRows();
      const idx = coreRows.findIndex((row) => row && String(row[0]).trim() === id);
      if (idx === -1) return false;

      const rowIndex0Based = idx + 1; // Row 0 is headers
      await this._sheetsFetch(':batchUpdate', {
        method: 'POST',
        body: JSON.stringify({
          requests: [
            {
              deleteDimension: {
                range: {
                  sheetId: this._sheetNumericId,
                  dimension: 'ROWS',
                  startIndex: rowIndex0Based,
                  endIndex: rowIndex0Based + 1,
                },
              },
            },
          ],
        }),
      });
      return true;
    });
  }

  // --- Dynamic Admin Accounts (stored in sibling tab GoodSirAdmins) ---
  async _fetchAdminRows() {
    await this._ensureAdminSheetAndHeaders();
    const range = encodeURIComponent(`'${this.adminSheetName}'!A2:D`);
    const res = await this._sheetsFetch(`/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
    return res.values || [];
  }

  async listAdmins({ bypassCache = false } = {}) {
    if (!bypassCache && this._adminsCache && Date.now() - this._adminsCacheAt < ADMINS_CACHE_TTL_MS) {
      return this._adminsCache;
    }
    const rows = await this._fetchAdminRows();
    const admins = rows.filter((row) => row && row[0]).map(rowToAdmin);
    this._adminsCache = admins;
    this._adminsCacheAt = Date.now();
    return admins;
  }

  async addAdmin({ username, passwordHash, createdBy = '' }) {
    return this._enqueueWrite(async () => {
      const admins = await this.listAdmins({ bypassCache: true });
      if (admins.some((a) => a.username.toLowerCase() === username.toLowerCase())) {
        throw Object.assign(new Error(`管理员「${username}」已存在`), { statusCode: 409 });
      }
      const entry = {
        username,
        passwordHash,
        createdBy,
        createdAt: new Date().toISOString(),
      };
      const range = encodeURIComponent(`'${this.adminSheetName}'!A:D`);
      await this._sheetsFetch(
        `/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          body: JSON.stringify({
            values: [[entry.username, entry.passwordHash, entry.createdBy, entry.createdAt]],
          }),
        }
      );
      this._adminsCache = [...admins, entry];
      this._adminsCacheAt = Date.now();
      return entry;
    });
  }

  async removeAdmin(username) {
    return this._enqueueWrite(async () => {
      const rows = await this._fetchAdminRows();
      const idx = rows.findIndex(
        (row) => row && String(row[0]).trim().toLowerCase() === String(username).toLowerCase()
      );
      if (idx === -1) return false;

      const rowIndex0Based = idx + 1;
      await this._sheetsFetch(':batchUpdate', {
        method: 'POST',
        body: JSON.stringify({
          requests: [
            {
              deleteDimension: {
                range: {
                  sheetId: this._adminSheetNumericId,
                  dimension: 'ROWS',
                  startIndex: rowIndex0Based,
                  endIndex: rowIndex0Based + 1,
                },
              },
            },
          ],
        }),
      });
      this._adminsCache = null;
      return true;
    });
  }

  async listTransactions({ orderId = '' } = {}) {
    await this._ensureTransactionsSheetAndHeaders();
    const range = encodeURIComponent(`'${this.transactionsSheetName}'!A2:N`);
    const res = await this._sheetsFetch(`/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
    const rows = res.values || [];
    const list = [];
    const target = String(orderId || '').trim();
    for (let i = 0; i < rows.length; i++) {
      if (!rows[i] || !rows[i][0]) continue;
      const tx = rowToTransaction(rows[i]);
      if (target && tx.orderId !== target) continue;
      list.push(tx);
    }
    return list;
  }

  async addTransaction(tx) {
    return this._enqueueWrite(async () => {
      await this._ensureTransactionsSheetAndHeaders();
      const entry = {
        ...tx,
        id: tx.id || generateTransactionId(),
        amount: Math.abs(Number(tx.amount) || 0),
        createdAt: tx.createdAt || new Date().toISOString(),
      };
      const range = encodeURIComponent(`'${this.transactionsSheetName}'!A:N`);
      await this._sheetsFetch(
        `/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          body: JSON.stringify({ values: [transactionToRow(entry)] }),
        }
      );
      return entry;
    });
  }

  async updateTransaction(id, data) {
    return this._enqueueWrite(async () => {
      await this._ensureTransactionsSheetAndHeaders();
      const range = encodeURIComponent(`'${this.transactionsSheetName}'!A2:N`);
      const res = await this._sheetsFetch(`/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
      const rows = res.values || [];
      const idx = rows.findIndex((row) => row && String(row[0]).trim() === String(id || '').trim());
      if (idx === -1) return null;
      const existing = rowToTransaction(rows[idx]);
      const updated = normalizeTransactionScreenshots({
        ...existing,
        ...data,
        id: existing.id,
        createdAt: existing.createdAt,
        amount: Math.abs(Number(data.amount != null ? data.amount : existing.amount) || 0),
      });
      const sheetRowNumber = idx + 2;
      const writeRange = encodeURIComponent(
        `'${this.transactionsSheetName}'!A${sheetRowNumber}:N${sheetRowNumber}`
      );
      await this._sheetsFetch(`/values/${writeRange}?valueInputOption=RAW`, {
        method: 'PUT',
        body: JSON.stringify({ values: [transactionToRow(updated)] }),
      });
      return updated;
    });
  }

  async deleteTransaction(id) {
    return this._enqueueWrite(async () => {
      await this._ensureTransactionsSheetAndHeaders();
      const range = encodeURIComponent(`'${this.transactionsSheetName}'!A2:A`);
      const res = await this._sheetsFetch(`/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
      const rows = res.values || [];
      const idx = rows.findIndex((row) => row && String(row[0]).trim() === String(id || '').trim());
      if (idx === -1) return false;
      const rowIndex0Based = idx + 1;
      await this._sheetsFetch(':batchUpdate', {
        method: 'POST',
        body: JSON.stringify({
          requests: [
            {
              deleteDimension: {
                range: {
                  sheetId: this._transactionsSheetNumericId,
                  dimension: 'ROWS',
                  startIndex: rowIndex0Based,
                  endIndex: rowIndex0Based + 1,
                },
              },
            },
          ],
        }),
      });
      return true;
    });
  }

  async patchRecordFields(id, patch, { actor = '' } = {}) {
    const records = await this.list();
    const existing = records.find((r) => r.id === id);
    if (!existing) return null;
    return this.update(
      id,
      {
        ...existing,
        ...patch,
        paymentScreenshot: existing.paymentScreenshot || '',
      },
      { actor }
    );
  }

  getStatus() {
    const id = this.spreadsheetId || '';
    const masked = id.length > 10 ? `${id.slice(0, 6)}...${id.slice(-4)}` : id;
    return {
      mode: 'sheets',
      label: '已连接 Google Sheets',
      connected: true,
      sheetName: this.sheetName,
      sheetIdPreview: masked,
      storagePath: null,
      concurrencyProtection: '写操作串行锁 + 修改冲突检测已启用',
      message: `所有新增、修改和删除都会实时同步到 Google Sheets 工作表「${this.sheetName}」。`,
    };
  }
}

module.exports = {
  GoogleSheetsStore,
  rowToRecord,
  recordToRow,
  recordToExtraRow,
  parseAppendedRowNumber,
};
