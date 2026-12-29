const PLAN_OPTIONS_MAP = {
  Claude: ['Pro', 'Max', 'Ultra'],
  Gemini: ['Pro', 'Ultra 5X', 'Ultra 20X'],
  ChatGPT: ['Plus', 'Pro 100', 'Pro 200', 'Pro 500'],
  Grok: ['Premium', 'Super', 'Ultra'],
  TBD: [],
};

const ALLOWED_PLANS = Object.keys(PLAN_OPTIONS_MAP);
const ALLOWED_YES_NO = ['是', '否'];
const ALLOWED_ACCOUNT_STATUS = ['ON', 'OFF'];
const ALLOWED_WARRANTY_TIER = ['Yes', 'No'];
const ALLOWED_SCREENSHOT_MIME = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
const MAX_SCREENSHOT_BASE64_CHARS = 3.6 * 1024 * 1024;

const SHEET_HEADERS = [
  'ID',
  'Name/称号',
  'Email',
  '微信号',
  'Telegram账号',
  '电话',
  '购买方案',
  '具体计划',
  '方案价格',
  '币种',
  '是否支付',
  '是否交付',
  '交付号邮箱',
  '账号状态',
  '方案开始时间',
  '下次续费时间',
  '创建时间',
  '更新时间',
  '最后操作人',
];

const SHEET_EXTRA_HEADERS = ['Warranty Tier', 'Payment Screenshot'];

function normalizeWarrantyTier(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw === '包退款' || raw.toLowerCase() === 'yes') return 'Yes';
  if (raw === '不退款' || raw.toLowerCase() === 'no') return 'No';
  return raw;
}

function isSafePaymentScreenshotUrl(value) {
  const url = String(value ?? '').trim();
  if (!url) return true;
  if (url.length > 500) return false;
  if (url.startsWith('/uploads/screenshots/')) {
    const relativePath = url.slice('/uploads/screenshots/'.length);
    if (!relativePath || relativePath.includes('..') || relativePath.includes('\\')) return false;
    let decoded = relativePath;
    try {
      decoded = decodeURIComponent(relativePath);
    } catch {
      return false;
    }
    if (!decoded || decoded.includes('..') || decoded.includes('\\') || decoded.startsWith('/')) {
      return false;
    }
    const segments = decoded.split('/');
    if (segments.length === 1) {
      return /^[A-Za-z0-9._-]{1,120}$/.test(segments[0]);
    }
    const folderOk = (segment) =>
      Boolean(segment) &&
      segment !== '.' &&
      segment !== '..' &&
      segment.length <= 120 &&
      /^[\p{L}\p{N} @._+\-]+$/u.test(segment);
    const fileOk = (segment) => /^[A-Za-z0-9._-]{1,120}$/.test(segment);
    if (segments.length === 2) {
      return folderOk(segments[0]) && fileOk(segments[1]);
    }
    if (segments.length !== 3) return false;
    return folderOk(segments[0]) && folderOk(segments[1]) && fileOk(segments[2]);
  }
  return /^https:\/\/(drive\.google\.com|docs\.google\.com)\//i.test(url);
}

const ADMIN_SHEET_HEADERS = ['用户名', '密码哈希', '添加人', '创建时间'];

/**
 * Validate date field: either exact "0" (when unsure) or a valid calendar date DD/MM/YYYY.
 */
function isValidStartDate(value) {
  if (value === '0') return true;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  if (!match) return false;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (year < 1900 || year > 2199) return false;
  if (month < 1 || month > 12) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/**
 * Validate and normalize an incoming customer purchase record payload.
 * Returns { ok: true, data } or { ok: false, errors: Record<string, string>, message: string }.
 */
function validateRecordInput(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      errors: { _form: '请提交有效的登记信息' },
      message: '请提交有效的登记信息',
    };
  }

  const existingPaymentScreenshot = String(
    (options && options.existingPaymentScreenshot) || ''
  ).trim();
  const requirePaymentScreenshot = !(options && options.requirePaymentScreenshot === false);

  const errors = {};

  const name = String(payload.name ?? '').trim();
  if (!name) {
    errors.name = '请填写 Name/称号';
  } else if (name.length > 120) {
    errors.name = 'Name/称号 最多 120 个字符';
  }

  const email = String(payload.email ?? '').trim();
  if (!email) {
    errors.email = '请填写 Email';
  } else if (email.length > 160 || !isValidEmail(email)) {
    errors.email = '请输入有效的 Email 地址（例如 user@example.com）';
  }

  const wechat = String(payload.wechat ?? '').trim();
  if (wechat.length > 100) {
    errors.wechat = '微信号最多 100 个字符';
  }

  const telegram = String(payload.telegram ?? '').trim();
  if (telegram.length > 100) {
    errors.telegram = 'Telegram账号最多 100 个字符';
  }

  const phone = String(payload.phone ?? '').trim();
  if (phone.length > 50) {
    errors.phone = '电话最多 50 个字符';
  }

  const plan = String(payload.plan ?? '').trim();
  if (!ALLOWED_PLANS.includes(plan)) {
    errors.plan = '购买方案请五选一：Claude / Gemini / ChatGPT / Grok / TBD';
  }

  let planDetail = String(payload.planDetail ?? '').trim();
  if (plan === 'Grok' && planDetail === 'Preimum') {
    planDetail = 'Premium';
  }

  if (ALLOWED_PLANS.includes(plan)) {
    const allowedDetails = PLAN_OPTIONS_MAP[plan];
    if (plan === 'TBD') {
      if (planDetail.length > 300) {
        errors.planDetail = 'TBD 备注最多 300 个字符';
      }
    } else if (!allowedDetails.includes(planDetail)) {
      errors.planDetail = `请选择 ${plan} 的具体计划（${allowedDetails.join(' / ')}）`;
    }
  }

  const rawPrice = payload.price;
  let price;
  if (rawPrice === '' || rawPrice === null || rawPrice === undefined) {
    errors.price = '请填写客户成交价（不确定先填 0）';
  } else {
    const parsed = Number(rawPrice);
    if (!Number.isFinite(parsed) || parsed < 0) {
      errors.price = '客户成交价需为大于或等于 0 的数字';
    } else {
      price = Math.round(parsed * 100) / 100;
    }
  }

  const rawCompanyReceived = payload.companyReceivedAmount;
  const companyReceivedAmountProvided = !(
    rawCompanyReceived === '' ||
    rawCompanyReceived === null ||
    rawCompanyReceived === undefined
  );
  let companyReceivedAmount;
  if (companyReceivedAmountProvided) {
    const parsedCompanyReceived = Number(rawCompanyReceived);
    if (!Number.isFinite(parsedCompanyReceived) || parsedCompanyReceived < 0) {
      errors.companyReceivedAmount = '公司实收首付需为大于或等于 0 的数字';
    } else {
      companyReceivedAmount = Math.round(parsedCompanyReceived * 100) / 100;
    }
  }

  const currency = String(payload.currency ?? '').trim().toUpperCase();
  if (!currency) {
    errors.currency = '请填写币种（如 CNY / USD / SGD）';
  } else if (!/^[A-Z0-9$¥€£₩₹]{1,12}$/.test(currency)) {
    errors.currency = '请输入规范的币种代码（如 CNY / USD / SGD）';
  }

  const paid = String(payload.paid ?? '').trim();
  if (!ALLOWED_YES_NO.includes(paid)) {
    errors.paid = '是否支付请选择「是」或「否」';
  }

  const delivered = String(payload.delivered ?? '').trim();
  if (!ALLOWED_YES_NO.includes(delivered)) {
    errors.delivered = '是否交付请选择「是」或「否」';
  }

  // Conditional fields required when delivered === '是'
  let deliveryEmail = '';
  let accountStatus = '';
  if (delivered === '是') {
    deliveryEmail = String(payload.deliveryEmail ?? '').trim();
    if (!deliveryEmail) {
      errors.deliveryEmail = '已交付时，交付号邮箱为必填项';
    } else if (deliveryEmail.length > 160 || !isValidEmail(deliveryEmail)) {
      errors.deliveryEmail = '请输入有效的交付号邮箱地址（例如 user@example.com）';
    }

    accountStatus = String(payload.accountStatus ?? '').trim().toUpperCase();
    if (!ALLOWED_ACCOUNT_STATUS.includes(accountStatus)) {
      errors.accountStatus = '已交付时，账号状态必须选择 ON 或 OFF';
    }
  }

  const startDate = String(payload.startDate ?? '').trim();
  if (!startDate) {
    errors.startDate = '请填写方案开始时间（DD/MM/YYYY 或 0）';
  } else if (!isValidStartDate(startDate)) {
    errors.startDate = '日期格式需为 DD/MM/YYYY（如 09/12/2026），不确定请填 0';
  }

  const nextRenewalDate = String(payload.nextRenewalDate ?? '').trim();
  if (!nextRenewalDate) {
    errors.nextRenewalDate = '请填写下次续费时间（DD/MM/YYYY 或 0）';
  } else if (!isValidStartDate(nextRenewalDate)) {
    errors.nextRenewalDate = '下次续费时间格式需为 DD/MM/YYYY（如 09/01/2027），不确定请填 0';
  }

  const warrantyTier = normalizeWarrantyTier(payload.warrantyTier);
  if (warrantyTier && !ALLOWED_WARRANTY_TIER.includes(warrantyTier)) {
    errors.warrantyTier = 'Warranty Tier 请选择「包退款」或「不退款」';
  }

  const paymentScreenshot = String(payload.paymentScreenshot ?? '').trim();
  if (paymentScreenshot && !isSafePaymentScreenshotUrl(paymentScreenshot)) {
    errors.paymentScreenshot = '收款截图链接无效';
  }

  const paymentScreenshotData = String(payload.paymentScreenshotData ?? '').trim();
  let paymentScreenshotMime = String(payload.paymentScreenshotMime ?? '')
    .trim()
    .toLowerCase();
  if (paymentScreenshotMime === 'image/jpg') paymentScreenshotMime = 'image/jpeg';
  const paymentScreenshotFileName = String(payload.paymentScreenshotFileName ?? '').trim();

  if (paymentScreenshotData) {
    if (paymentScreenshotData.length > MAX_SCREENSHOT_BASE64_CHARS) {
      errors.paymentScreenshot = '收款截图过大，请压缩后再上传';
    } else if (
      paymentScreenshotMime &&
      !ALLOWED_SCREENSHOT_MIME.includes(paymentScreenshotMime)
    ) {
      errors.paymentScreenshot = '收款截图仅支持 PNG / JPG / WebP 图片';
    } else if (
      !/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(paymentScreenshotData) &&
      !/^[A-Za-z0-9+/=\s]+$/.test(paymentScreenshotData)
    ) {
      errors.paymentScreenshot = '收款截图数据格式无效';
    }
  }

  if (
    requirePaymentScreenshot &&
    paid === '是' &&
    !errors.paymentScreenshot &&
    !paymentScreenshotData &&
    !paymentScreenshot &&
    !existingPaymentScreenshot
  ) {
    errors.paymentScreenshot = '已支付订单必须上传收款截图';
  }

  if (Object.keys(errors).length > 0) {
    const firstMessage = Object.values(errors)[0];
    return { ok: false, errors, message: firstMessage };
  }

  return {
    ok: true,
    data: {
      name,
      email,
      wechat,
      telegram,
      phone,
      plan,
      planDetail,
      price,
      currency,
      paid,
      delivered,
      deliveryEmail,
      accountStatus,
      startDate,
      nextRenewalDate,
      warrantyTier,
      paymentScreenshot,
      paymentScreenshotData,
      paymentScreenshotMime,
      paymentScreenshotFileName,
      ...(companyReceivedAmountProvided ? { companyReceivedAmount } : {}),
    },
  };
}

module.exports = {
  PLAN_OPTIONS_MAP,
  ALLOWED_PLANS,
  ALLOWED_YES_NO,
  ALLOWED_ACCOUNT_STATUS,
  ALLOWED_WARRANTY_TIER,
  ALLOWED_SCREENSHOT_MIME,
  SHEET_HEADERS,
  SHEET_EXTRA_HEADERS,
  ADMIN_SHEET_HEADERS,
  isValidStartDate,
  isValidEmail,
  normalizeWarrantyTier,
  isSafePaymentScreenshotUrl,
  validateRecordInput,
};
