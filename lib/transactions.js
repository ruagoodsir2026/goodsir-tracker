const crypto = require('node:crypto');
const { isSafePaymentScreenshotUrl, PLAN_OPTIONS_MAP } = require('./validation');

const TRANSACTIONS_SHEET_NAME = 'Transactions';

const TRANSACTION_HEADERS = [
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
];

const TRANSACTION_TYPES = ['Initial', 'Upgrade', 'Renewal', 'Refund'];
const PAID_TYPES = ['Initial', 'Upgrade', 'Renewal'];
const ALLOWED_SCREENSHOT_MIME = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
const MAX_SCREENSHOT_BASE64_CHARS = 3.6 * 1024 * 1024;
const MAX_SCREENSHOTS_PER_TX = 8;
const MAX_NOTES_LENGTH = 500;
const MAX_PLAN_LENGTH = 80;
const BILLING_TIME_ZONE = 'Asia/Hong_Kong';

function generateTransactionId() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `TX-${stamp}-${rand}`;
}

function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

function isValidIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isValidDdMmYyyy(value) {
  if (value === '0') return true;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(value || '').trim());
  if (!match) return false;
  return isValidIsoDate(`${match[3]}-${match[2]}-${match[1]}`);
}

function ddMmYyyyToIso(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '0') return '';
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (!match || !isValidDdMmYyyy(raw)) return '';
  return `${match[3]}-${match[2]}-${match[1]}`;
}

function isoToDdMmYyyy(value) {
  const raw = String(value || '').trim();
  if (!isValidIsoDate(raw)) return '';
  const [year, month, day] = raw.split('-');
  return `${day}/${month}/${year}`;
}

function todayIsoDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BILLING_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

function normalizeTransactionDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (isValidIsoDate(raw)) return raw;
  if (isValidDdMmYyyy(raw) && raw !== '0') return ddMmYyyyToIso(raw);
  return '';
}

function recordDateToIso(record) {
  if (!record) return todayIsoDate();
  const fromStart = ddMmYyyyToIso(record.startDate);
  if (fromStart) return fromStart;
  const created = String(record.createdAt || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(created)) return created.slice(0, 10);
  return todayIsoDate();
}

function normalizeType(value) {
  const raw = String(value || '').trim();
  const map = {
    initial: 'Initial',
    upgrade: 'Upgrade',
    renewal: 'Renewal',
    refund: 'Refund',
    首付: 'Initial',
    首付补录: 'Initial',
    升级: 'Upgrade',
    升级补差: 'Upgrade',
    续费: 'Renewal',
    退款: 'Refund',
  };
  if (TRANSACTION_TYPES.includes(raw)) return raw;
  return map[raw.toLowerCase()] || map[raw] || '';
}

function uniqueUrls(list) {
  const seen = new Set();
  const urls = [];
  for (const item of list || []) {
    const url = String(item || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function parseScreenshotUrls(value) {
  if (Array.isArray(value)) return uniqueUrls(value);
  const raw = String(value || '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return uniqueUrls(parsed);
    } catch {
      // Fall through to newline / comma parsing.
    }
  }
  return uniqueUrls(raw.split(/\r?\n+/).map((part) => part.trim()).filter(Boolean));
}

function serializeScreenshotUrls(value) {
  return parseScreenshotUrls(value).join('\n');
}

function collectScreenshotUploads(payload = {}) {
  const uploads = [];
  const pushUpload = (item) => {
    if (!item) return;
    if (typeof item === 'string') {
      const data = item.trim();
      if (data) uploads.push({ data, mime: '', fileName: '' });
      return;
    }
    const data = String(
      item.data ?? item.screenshotData ?? item.paymentScreenshotData ?? ''
    ).trim();
    if (!data) return;
    uploads.push({
      data,
      mime: String(item.mime ?? item.screenshotMime ?? item.paymentScreenshotMime ?? '')
        .trim()
        .toLowerCase(),
      fileName: String(
        item.fileName ?? item.screenshotFileName ?? item.paymentScreenshotFileName ?? ''
      ).trim(),
    });
  };

  if (Array.isArray(payload.screenshots)) {
    payload.screenshots.forEach(pushUpload);
  } else if (Array.isArray(payload.screenshotDataList)) {
    payload.screenshotDataList.forEach(pushUpload);
  }

  const single = String(payload.screenshotData ?? payload.paymentScreenshotData ?? '').trim();
  if (single) {
    pushUpload({
      data: single,
      mime: payload.screenshotMime ?? payload.paymentScreenshotMime,
      fileName: payload.screenshotFileName ?? payload.paymentScreenshotFileName,
    });
  }
  return uploads;
}

function normalizeTransactionScreenshots(tx) {
  if (!tx || typeof tx !== 'object') return tx;
  const urls = parseScreenshotUrls(
    tx.screenshotUrls && tx.screenshotUrls.length ? tx.screenshotUrls : tx.screenshotUrl
  );
  return {
    ...tx,
    screenshotUrls: urls,
    screenshotUrl: urls[0] || '',
  };
}

function isTruthyFlag(value) {
  if (value === true || value === 1) return true;
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === '是';
}

function validateTransactionInput(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      errors: { _form: '请提交有效的流水信息' },
      message: '请提交有效的流水信息',
    };
  }

  const existingScreenshot = String(options.existingScreenshot || '').trim();
  const errors = {};

  const orderId = String(payload.orderId ?? '').trim();
  if (!orderId) {
    errors.orderId = '请指定订单 ID';
  } else if (orderId.length > 80) {
    errors.orderId = '订单 ID 过长';
  }

  const type = normalizeType(payload.type);
  if (!type) {
    errors.type = '请选择流水类型：首付 / 升级 / 续费 / 退款';
  }

  const plan = String(payload.plan ?? '').trim();
  if (plan.length > MAX_PLAN_LENGTH) {
    errors.plan = `计划名称最多 ${MAX_PLAN_LENGTH} 个字符`;
  }

  let amount;
  const rawAmount = payload.amount;
  if (rawAmount === '' || rawAmount === null || rawAmount === undefined) {
    errors.amount = '请填写金额';
  } else {
    const parsed = Number(rawAmount);
    if (!Number.isFinite(parsed) || parsed < 0) {
      errors.amount = '金额需为大于或等于 0 的数字（退款也请填正数）';
    } else {
      amount = roundMoney(parsed);
    }
  }

  const currency = String(payload.currency ?? 'CNY')
    .trim()
    .toUpperCase() || 'CNY';
  if (!/^[A-Z0-9$¥€£₩₹]{1,12}$/.test(currency)) {
    errors.currency = '请输入规范的币种代码（如 CNY / USD / SGD）';
  }

  const transactionDate = normalizeTransactionDate(payload.transactionDate || payload.date);
  if (!transactionDate) {
    errors.transactionDate = '交易日期需为 YYYY-MM-DD';
  }

  const notes = String(payload.notes ?? '').trim();
  if (notes.length > MAX_NOTES_LENGTH) {
    errors.notes = `备注最多 ${MAX_NOTES_LENGTH} 个字符`;
  }

  const screenshotUrls = parseScreenshotUrls(
    payload.screenshotUrls ?? payload.screenshotUrl ?? payload.paymentScreenshot ?? ''
  );
  for (const url of screenshotUrls) {
    if (!isSafePaymentScreenshotUrl(url)) {
      errors.screenshotUrl = '截图链接无效';
      break;
    }
  }

  const screenshots = collectScreenshotUploads(payload);
  const existingCount = parseScreenshotUrls(existingScreenshot).length;
  const appendScreenshots = isTruthyFlag(payload.appendScreenshots);
  if (screenshots.length + (appendScreenshots ? existingCount : screenshotUrls.length) > MAX_SCREENSHOTS_PER_TX) {
    errors.screenshotUrl = `每笔流水最多 ${MAX_SCREENSHOTS_PER_TX} 张截图`;
  }
  if (type === 'Refund' && amount === 0) {
    const hasNotes = Boolean(notes);
    const hasNewShots = screenshots.length > 0;
    const hasUrls = screenshotUrls.length > 0;
    const hasExisting = existingCount > 0;
    if (!hasNotes && !hasNewShots && !hasUrls && !hasExisting) {
      errors.notes = '¥0 退款需填写备注或上传截图，以免误记空白流水';
    }
  }
  for (const shot of screenshots) {
    let mime = shot.mime === 'image/jpg' ? 'image/jpeg' : shot.mime;
    if (shot.data.length > MAX_SCREENSHOT_BASE64_CHARS) {
      errors.screenshotUrl = '截图过大，请压缩后再上传';
      break;
    }
    if (mime && !ALLOWED_SCREENSHOT_MIME.includes(mime)) {
      errors.screenshotUrl = '截图仅支持 PNG / JPG / WebP 图片';
      break;
    }
    if (
      !/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(shot.data) &&
      !/^[A-Za-z0-9+/=\s]+$/.test(shot.data)
    ) {
      errors.screenshotUrl = '截图数据格式无效';
      break;
    }
  }

  const syncParent = isTruthyFlag(payload.syncParent);
  const syncPlanDetail = String(payload.syncPlanDetail ?? payload.planDetail ?? '').trim();
  const syncNextRenewalDate = String(payload.syncNextRenewalDate ?? '').trim();
  const rawSyncPrice = payload.syncPrice ?? payload.newPrice;
  const syncPriceProvided =
    rawSyncPrice !== undefined && rawSyncPrice !== null && String(rawSyncPrice).trim() !== '';
  let syncPrice = '';
  if (syncParent) {
    if (type !== 'Upgrade' && type !== 'Renewal') {
      errors.syncParent = '只有升级或续费可以同步更新订单';
    }
    if (syncNextRenewalDate && !isValidDdMmYyyy(syncNextRenewalDate)) {
      errors.syncNextRenewalDate = '下次续费时间格式需为 DD/MM/YYYY 或 0';
    }
    if (type === 'Upgrade' && syncPlanDetail.length > 300) {
      errors.syncPlanDetail = '具体计划最多 300 个字符';
    }
    if (syncPriceProvided) {
      const parsedSyncPrice =
        typeof rawSyncPrice === 'number' || typeof rawSyncPrice === 'string'
          ? Number(String(rawSyncPrice).trim())
          : NaN;
      if (!Number.isFinite(parsedSyncPrice) || parsedSyncPrice < 0) {
        errors.syncPrice = '同步后的客户成交价需为大于或等于 0 的数字';
      } else {
        syncPrice = Math.round(parsedSyncPrice * 100) / 100;
      }
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, message: Object.values(errors)[0] };
  }

  return {
    ok: true,
    data: {
      orderId,
      type,
      plan,
      amount,
      currency,
      transactionDate,
      notes,
      screenshotUrl: screenshotUrls[0] || '',
      screenshotUrls,
      screenshots,
      screenshotData: screenshots[0] ? screenshots[0].data : '',
      screenshotMime: screenshots[0] ? screenshots[0].mime : '',
      screenshotFileName: screenshots[0] ? screenshots[0].fileName : '',
      appendScreenshots,
      syncParent,
      syncPlanDetail: syncParent && type === 'Upgrade' ? syncPlanDetail || plan : '',
      syncNextRenewalDate: syncParent ? syncNextRenewalDate : '',
      syncPrice: syncParent && syncPriceProvided ? syncPrice : '',
      existingScreenshot,
    },
  };
}

function transactionToRow(tx) {
  return [
    tx.id || '',
    tx.orderId || '',
    tx.accountId || '',
    tx.deliveryEmail || '',
    tx.type || '',
    tx.plan || '',
    Number(tx.amount) || 0,
    tx.currency || 'CNY',
    tx.transactionDate || '',
    serializeScreenshotUrls(tx.screenshotUrls && tx.screenshotUrls.length ? tx.screenshotUrls : tx.screenshotUrl),
    tx.notes || '',
    tx.operator || '',
    tx.createdAt || '',
    tx.provider || '',
  ];
}

function rowToTransaction(row) {
  const amountNum = Number(row && row[6]);
  return normalizeTransactionScreenshots({
    id: String((row && row[0]) || '').trim(),
    orderId: String((row && row[1]) || '').trim(),
    accountId: String((row && row[2]) || '').trim(),
    deliveryEmail: String((row && row[3]) || '').trim(),
    type: normalizeType(row && row[4]) || String((row && row[4]) || '').trim(),
    plan: String((row && row[5]) || '').trim(),
    amount: Number.isFinite(amountNum) ? roundMoney(Math.abs(amountNum)) : 0,
    currency: String((row && row[7]) || 'CNY').trim() || 'CNY',
    transactionDate: normalizeTransactionDate(row && row[8]) || String((row && row[8]) || '').trim(),
    screenshotUrl: String((row && row[9]) || '').trim(),
    notes: String((row && row[10]) || '').trim(),
    operator: String((row && row[11]) || '').trim(),
    createdAt: String((row && row[12]) || '').trim(),
    // Column N (Provider) is absent on legacy 13-column rows.
    provider: String((row && row[13]) || '').trim(),
    synthetic: false,
  });
}

function sortTransactionsChronologically(list) {
  return [...(list || [])].sort((a, b) => {
    const dateCmp = String(a.transactionDate || '').localeCompare(String(b.transactionDate || ''));
    if (dateCmp !== 0) return dateCmp;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
}

function buildBaselineInitial(record) {
  if (!record || record.paid !== '是') return null;
  return {
    id: `BASELINE-${record.id}`,
    orderId: record.id,
    accountId: record.accountId || '',
    deliveryEmail: record.deliveryEmail || '',
    type: 'Initial',
    plan: record.planDetail || record.plan || '',
    amount: roundMoney(record.price || 0),
    currency: record.currency || 'CNY',
    transactionDate: recordDateToIso(record),
    screenshotUrl: record.paymentScreenshot || '',
    screenshotUrls: parseScreenshotUrls(record.paymentScreenshot || ''),
    notes: '尚未写入公司实收流水，暂按订单成交价显示',
    operator: '',
    createdAt: record.createdAt || '',
    provider: String(record.plan || '').trim(),
    synthetic: true,
  };
}

function transactionsForOrder(transactions, orderId) {
  const target = String(orderId || '').trim();
  return (transactions || []).filter((tx) => String(tx.orderId || '').trim() === target);
}

function hasInitialTransaction(transactions, orderId) {
  return transactionsForOrder(transactions, orderId).some((tx) => tx.type === 'Initial' && !tx.synthetic);
}

function buildOrderTimeline(record, transactions) {
  const orderTx = sortTransactionsChronologically(transactionsForOrder(transactions, record && record.id));
  const timeline = [];
  if (record && !hasInitialTransaction(orderTx, record.id)) {
    const baseline = buildBaselineInitial(record);
    if (baseline) timeline.push(baseline);
  }
  for (const tx of orderTx) timeline.push({ ...tx, synthetic: false });
  return sortTransactionsChronologically(timeline);
}

function computeOrderTotals(record, transactions) {
  const timeline = record ? buildOrderTimeline(record, transactions) : sortTransactionsChronologically(transactions || []);
  let totalPaid = 0;
  let totalRefunded = 0;
  for (const tx of timeline) {
    const amount = roundMoney(Math.abs(Number(tx.amount) || 0));
    if (tx.type === 'Refund') totalRefunded = roundMoney(totalRefunded + amount);
    else if (PAID_TYPES.includes(tx.type)) totalPaid = roundMoney(totalPaid + amount);
  }
  return {
    totalPaid,
    totalRefunded,
    netReceived: roundMoney(totalPaid - totalRefunded),
    timeline,
  };
}

function computeLedgerSummaries(records, transactions) {
  const summaries = {};
  for (const record of records || []) {
    if (!record || !record.id) continue;
    const totals = computeOrderTotals(record, transactions);
    summaries[record.id] = {
      totalPaid: totals.totalPaid,
      totalRefunded: totals.totalRefunded,
      netReceived: totals.netReceived,
      hasRefund: totals.totalRefunded > 0,
      hasRefundTransaction: hasRefundTransaction(transactions, record.id),
      transactionCount: totals.timeline.length,
    };
  }
  return summaries;
}

function isOmittedMoney(value) {
  return value === undefined || value === null || value === '';
}

function resolveInitialCompanyAmount(record, companyReceivedAmount) {
  if (!isOmittedMoney(companyReceivedAmount)) return roundMoney(companyReceivedAmount);
  if (record && !isOmittedMoney(record.companyReceivedAmount)) {
    return roundMoney(record.companyReceivedAmount);
  }
  return roundMoney((record && record.price) || 0);
}

function buildInitialTransactionFromRecord(
  record,
  { actor = '', screenshotUrl = '', companyReceivedAmount, notes } = {}
) {
  if (!record || record.paid !== '是') return null;
  const shot = screenshotUrl || record.paymentScreenshot || '';
  return {
    id: generateTransactionId(),
    orderId: record.id,
    accountId: record.accountId || '',
    deliveryEmail: record.deliveryEmail || '',
    type: 'Initial',
    plan: record.planDetail || record.plan || '',
    amount: resolveInitialCompanyAmount(record, companyReceivedAmount),
    currency: record.currency || 'CNY',
    transactionDate: recordDateToIso(record),
    screenshotUrl: shot,
    screenshotUrls: parseScreenshotUrls(shot),
    notes: String(notes || '').trim() || '订单首付',
    operator: actor || record.updatedBy || '',
    createdAt: new Date().toISOString(),
    provider: String(record.plan || '').trim(),
    synthetic: false,
  };
}

function orderSignInEmail(record) {
  if (!record) return '';
  return String(record.deliveryEmail || '').trim() || String(record.email || '').trim();
}

function orderPlanLabel(record) {
  if (!record) return '';
  const plan = String(record.plan || '').trim();
  const detail = String(record.planDetail || '').trim();
  if (plan && detail) {
    if (plan === 'TBD') return detail;
    return `${plan} ${detail}`;
  }
  return detail || plan;
}

function formatOrderCrossRef(record) {
  const email = orderSignInEmail(record) || '未填交付号邮箱';
  const plan = orderPlanLabel(record) || '未填方案';
  return `${email} (${plan})`;
}

function remainingRefundableNet(record, transactions) {
  return computeOrderTotals(record, transactions).netReceived;
}

function parseRefundOffset(payload) {
  const raw = payload && payload.refundOffset;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { invalid: true };
  }
  return {
    sourceOrderId: String(raw.sourceOrderId || '').trim(),
    offsetAmount: raw.offsetAmount,
    cashPaidAmount: raw.cashPaidAmount,
  };
}

function parseMoneyField(value) {
  if (value === '' || value === null || value === undefined) return { omitted: true, value: null };
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return { omitted: false, value: null, invalid: true };
  return { omitted: false, value: roundMoney(parsed) };
}

function validateRefundOffset({
  refundOffset,
  paid,
  newInitialAmount,
  sourceRecord,
  sourceTransactions,
} = {}) {
  const errors = {};
  if (!refundOffset || refundOffset.invalid) {
    errors.refundOffset = '退款抵扣信息无效';
    return { ok: false, errors, message: errors.refundOffset };
  }
  if (paid !== '是') {
    errors.refundOffset = '只有已支付订单才能关联旧单退款抵扣';
  }

  const sourceOrderId = String(refundOffset.sourceOrderId || '').trim();
  if (!sourceOrderId) {
    errors.sourceOrderId = '请选择要抵扣的旧订单';
  }

  const offsetParsed = parseMoneyField(refundOffset.offsetAmount);
  const cashParsed = parseMoneyField(refundOffset.cashPaidAmount);
  let offsetAmount;
  let cashPaidAmount;
  if (offsetParsed.omitted || offsetParsed.invalid || offsetParsed.value <= 0) {
    errors.offsetAmount = '旧单抵扣退款额需大于 0';
  } else {
    offsetAmount = offsetParsed.value;
  }
  if (cashParsed.omitted) {
    cashPaidAmount = 0;
  } else if (cashParsed.invalid || cashParsed.value < 0) {
    errors.cashPaidAmount = '本次客户实际补付需为大于或等于 0 的数字';
  } else {
    cashPaidAmount = cashParsed.value;
  }

  const initialAmount = roundMoney(newInitialAmount || 0);
  if (
    offsetAmount !== undefined &&
    cashPaidAmount !== undefined &&
    Math.abs(initialAmount - offsetAmount - cashPaidAmount) >= 0.01
  ) {
    errors.cashPaidAmount = '公司实收首付必须等于旧单抵扣退款额加本次客户实际补付';
  }

  if (sourceOrderId && !sourceRecord) {
    errors.sourceOrderId = '未找到要抵扣的旧订单';
  }

  let sourceRemainingNet;
  if (sourceRecord) {
    sourceRemainingNet = remainingRefundableNet(sourceRecord, sourceTransactions || []);
    if (offsetAmount !== undefined && offsetAmount > sourceRemainingNet) {
      errors.offsetAmount = `旧单可退余额不足（当前可退 ¥${sourceRemainingNet}）`;
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, message: Object.values(errors)[0] };
  }

  return {
    ok: true,
    data: {
      sourceOrderId,
      offsetAmount,
      cashPaidAmount,
      newInitialAmount: initialAmount,
      sourceRemainingNet,
    },
  };
}

function buildOffsetInitialNotes({ sourceRecord, offsetAmount, cashPaidAmount, userNotes } = {}) {
  const auto = `含旧单 ${formatOrderCrossRef(sourceRecord)} 退款抵扣 ¥${roundMoney(offsetAmount)} + 实付 ¥${roundMoney(cashPaidAmount)}`;
  const extra = String(userNotes || '').trim();
  if (!extra || extra === '订单首付') return auto;
  if (extra.includes(auto)) return extra;
  return `${auto}；${extra}`;
}

function buildOffsetRefundNotes(newRecord) {
  return `退款抵扣转入新单 ${formatOrderCrossRef(newRecord)}`;
}

function buildOffsetRefundTransaction({
  sourceRecord,
  newRecord,
  offsetAmount,
  actor = '',
  screenshotUrl = '',
} = {}) {
  const shot = screenshotUrl || (newRecord && newRecord.paymentScreenshot) || '';
  return {
    id: generateTransactionId(),
    orderId: sourceRecord.id,
    accountId: sourceRecord.accountId || '',
    deliveryEmail: sourceRecord.deliveryEmail || '',
    type: 'Refund',
    plan: sourceRecord.planDetail || sourceRecord.plan || '',
    amount: roundMoney(offsetAmount),
    currency: sourceRecord.currency || (newRecord && newRecord.currency) || 'CNY',
    transactionDate: recordDateToIso(newRecord),
    screenshotUrl: shot,
    screenshotUrls: parseScreenshotUrls(shot),
    notes: buildOffsetRefundNotes(newRecord),
    operator: actor || (newRecord && newRecord.updatedBy) || '',
    createdAt: new Date().toISOString(),
    provider: String(sourceRecord.plan || '').trim(),
    synthetic: false,
  };
}

const SHUTDOWN_NO_REFUND_REASONS = [
  '到期未续费',
  '无质保',
  '超 10 天质保期',
  '已抵扣至新单',
  '其他',
];

function hasRefundTransaction(transactions, orderId) {
  return transactionsForOrder(transactions, orderId).some(
    (tx) => tx && tx.type === 'Refund' && !tx.synthetic
  );
}

function normalizeAccountStatus(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

function isPaidOnToOffTransition(existing, next) {
  if (!existing || !next) return false;
  return (
    existing.paid === '是' &&
    normalizeAccountStatus(existing.accountStatus) === 'ON' &&
    normalizeAccountStatus(next.accountStatus) === 'OFF'
  );
}

function parseShutdownRefund(payload) {
  const raw = payload && payload.shutdownRefund;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { invalid: true };
  }
  return raw;
}

function formatNoRefundNotes(reason, extraNotes) {
  const base = `关停无需退款：${String(reason || '').trim()}`;
  const extra = String(extraNotes || '').trim();
  if (!extra) return base;
  if (extra.startsWith('关停无需退款：')) return extra;
  return `${base}；${extra}`;
}

function shutdownRefundMissingMessage() {
  return '已支付订单从 ON 关停为 OFF 时，请登记退款或选择无需退款原因。';
}

function validateShutdownRefund({
  existing,
  next,
  shutdownRefund,
  transactions,
} = {}) {
  if (!isPaidOnToOffTransition(existing, next)) {
    return { ok: true, required: false, alreadyHasRefund: false, data: null };
  }

  const alreadyHasRefund = hasRefundTransaction(transactions || [], existing && existing.id);
  if (alreadyHasRefund) {
    return { ok: true, required: false, alreadyHasRefund: true, data: null };
  }

  const missingMessage = shutdownRefundMissingMessage();
  if (!shutdownRefund) {
    return {
      ok: false,
      required: true,
      alreadyHasRefund: false,
      errors: { shutdownRefund: missingMessage },
      message: missingMessage,
    };
  }
  if (shutdownRefund.invalid) {
    return {
      ok: false,
      required: true,
      alreadyHasRefund: false,
      errors: { shutdownRefund: '关停退款信息无效' },
      message: '关停退款信息无效',
    };
  }

  const errors = {};
  const mode = String(shutdownRefund.mode || '').trim();
  const notes = String(shutdownRefund.notes ?? '').trim();
  const screenshots = collectScreenshotUploads(shutdownRefund);
  const transactionDate = normalizeTransactionDate(
    shutdownRefund.transactionDate || shutdownRefund.date || todayIsoDate()
  );

  if (notes.length > MAX_NOTES_LENGTH) {
    errors.notes = `备注最多 ${MAX_NOTES_LENGTH} 个字符`;
  }
  if (!transactionDate) {
    errors.transactionDate = '退款日期需为 YYYY-MM-DD';
  }
  if (screenshots.length > MAX_SCREENSHOTS_PER_TX) {
    errors.screenshotUrl = `每笔流水最多 ${MAX_SCREENSHOTS_PER_TX} 张截图`;
  }
  for (const shot of screenshots) {
    let mime = shot.mime === 'image/jpg' ? 'image/jpeg' : shot.mime;
    if (shot.data.length > MAX_SCREENSHOT_BASE64_CHARS) {
      errors.screenshotUrl = '截图过大，请压缩后再上传';
      break;
    }
    if (mime && !ALLOWED_SCREENSHOT_MIME.includes(mime)) {
      errors.screenshotUrl = '截图仅支持 PNG / JPG / WebP 图片';
      break;
    }
    if (
      !/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(shot.data) &&
      !/^[A-Za-z0-9+/=\s]+$/.test(shot.data)
    ) {
      errors.screenshotUrl = '截图数据格式无效';
      break;
    }
  }

  let amount = 0;
  let reason = '';
  let formattedNotes = notes;

  if (mode === 'refund') {
    const parsed = parseMoneyField(shutdownRefund.amount);
    if (parsed.omitted || parsed.invalid || parsed.value <= 0) {
      errors.amount = '退款金额需大于 0';
    } else {
      amount = parsed.value;
      const remaining = remainingRefundableNet(existing, transactions || []);
      if (amount > remaining) {
        errors.amount = `退款金额不能超过当前可退余额（¥${remaining}）`;
      }
    }
    if (!notes && screenshots.length === 0) {
      errors.notes = '有退款时请填写备注或上传退款截图';
    }
  } else if (mode === 'no_refund') {
    reason = String(shutdownRefund.reason || '').trim();
    if (!SHUTDOWN_NO_REFUND_REASONS.includes(reason)) {
      errors.reason = '请选择无需退款原因';
    } else if (reason === '其他' && !notes) {
      errors.notes = '选择「其他」时请填写补充说明';
    }
    amount = 0;
    formattedNotes = formatNoRefundNotes(reason, notes);
    if (formattedNotes.length > MAX_NOTES_LENGTH) {
      errors.notes = `备注最多 ${MAX_NOTES_LENGTH} 个字符`;
    }
  } else {
    errors.shutdownRefund = '请选择「有退款」或「无需退款（¥0）」';
  }

  if (Object.keys(errors).length > 0) {
    return {
      ok: false,
      required: true,
      alreadyHasRefund: false,
      errors,
      message: Object.values(errors)[0],
    };
  }

  return {
    ok: true,
    required: true,
    alreadyHasRefund: false,
    data: {
      mode,
      amount,
      reason,
      notes: formattedNotes,
      extraNotes: notes,
      transactionDate,
      screenshots,
      currency: (existing && existing.currency) || 'CNY',
      plan: (existing && (existing.planDetail || existing.plan)) || '',
    },
  };
}

function buildShutdownRefundTransactionPayload(record, data) {
  return {
    orderId: record.id,
    type: 'Refund',
    plan: data.plan || record.planDetail || record.plan || '',
    amount: data.amount,
    currency: data.currency || record.currency || 'CNY',
    transactionDate: data.transactionDate,
    notes: data.notes || '',
    screenshots: data.screenshots || [],
  };
}

function hasSyncPrice(data) {
  return Boolean(data) && data.syncPrice !== undefined && data.syncPrice !== null && data.syncPrice !== '';
}

// Check the synced 具体计划 against the order's 购买方案 (only knowable once the order is loaded).
// A legacy / custom value already stored on the order stays allowed so it is not rejected unchanged.
function validateParentSyncAgainstOrder(record, data) {
  const errors = {};
  if (!record || !data || !data.syncParent || data.type !== 'Upgrade') return { ok: true, errors };
  let detail = String(data.syncPlanDetail || '').trim();
  if (!detail) return { ok: true, errors };
  const plan = String(record.plan || '').trim();
  if (plan === 'Grok' && detail === 'Preimum') detail = 'Premium';
  const allowed = PLAN_OPTIONS_MAP[plan];
  if (!Array.isArray(allowed) || plan === 'TBD' || !allowed.length) return { ok: true, errors };
  const current = String(record.planDetail || '').trim();
  const currentNormalized = plan === 'Grok' && current === 'Preimum' ? 'Premium' : current;
  if (!allowed.includes(detail) && detail !== currentNormalized) {
    errors.syncPlanDetail = '请选择 ' + plan + ' 的具体计划（' + allowed.join(' / ') + '）';
    return { ok: false, errors, message: errors.syncPlanDetail };
  }
  return { ok: true, errors };
}

function applyParentSyncPatch(record, data) {
  if (!record || !data || !data.syncParent) return null;
  if (data.type !== 'Upgrade' && data.type !== 'Renewal') return null;
  const patch = {};
  if (data.type === 'Upgrade' && data.syncPlanDetail) {
    patch.planDetail = data.syncPlanDetail;
  }
  if (data.syncNextRenewalDate) {
    patch.nextRenewalDate = data.syncNextRenewalDate;
  }
  if (hasSyncPrice(data)) {
    patch.price = Number(data.syncPrice);
  }
  if (!Object.keys(patch).length) return null;
  return patch;
}

module.exports = {
  TRANSACTIONS_SHEET_NAME,
  TRANSACTION_HEADERS,
  TRANSACTION_TYPES,
  PAID_TYPES,
  MAX_SCREENSHOTS_PER_TX,
  parseScreenshotUrls,
  serializeScreenshotUrls,
  collectScreenshotUploads,
  normalizeTransactionScreenshots,
  generateTransactionId,
  roundMoney,
  isValidIsoDate,
  ddMmYyyyToIso,
  isoToDdMmYyyy,
  todayIsoDate,
  normalizeTransactionDate,
  recordDateToIso,
  normalizeType,
  validateTransactionInput,
  transactionToRow,
  rowToTransaction,
  sortTransactionsChronologically,
  buildBaselineInitial,
  transactionsForOrder,
  hasInitialTransaction,
  hasRefundTransaction,
  buildOrderTimeline,
  computeOrderTotals,
  computeLedgerSummaries,
  buildInitialTransactionFromRecord,
  applyParentSyncPatch,
  validateParentSyncAgainstOrder,
  isOmittedMoney,
  resolveInitialCompanyAmount,
  orderSignInEmail,
  orderPlanLabel,
  formatOrderCrossRef,
  remainingRefundableNet,
  parseRefundOffset,
  validateRefundOffset,
  buildOffsetInitialNotes,
  buildOffsetRefundNotes,
  buildOffsetRefundTransaction,
  SHUTDOWN_NO_REFUND_REASONS,
  isPaidOnToOffTransition,
  parseShutdownRefund,
  formatNoRefundNotes,
  validateShutdownRefund,
  buildShutdownRefundTransactionPayload,
};
