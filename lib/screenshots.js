const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ALLOWED_SCREENSHOT_MIME = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const MAX_SCREENSHOT_BYTES = 2.5 * 1024 * 1024;
const SCREENSHOT_URL_PREFIX = '/uploads/screenshots/';
const UNASSIGNED_FOLDER = 'unassigned';
const UNKNOWN_ORDER_FOLDER = 'unknown-order';
const MAX_FOLDER_NAME_LENGTH = 80;
const BILLING_TIME_ZONE = 'Asia/Hong_Kong';

function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return '';
}

function normalizeScreenshotMime(mime) {
  const clean = String(mime || '')
    .trim()
    .toLowerCase();
  if (clean === 'image/jpg') return 'image/jpeg';
  return ALLOWED_SCREENSHOT_MIME[clean] ? clean : '';
}

function decodeScreenshotPayload(payload = {}) {
  const raw = String(payload.paymentScreenshotData ?? '').trim();
  if (!raw) return null;

  const dataUrlMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(raw);
  const declaredMime = normalizeScreenshotMime(
    dataUrlMatch ? dataUrlMatch[1] : payload.paymentScreenshotMime
  );
  const base64 = (dataUrlMatch ? dataUrlMatch[2] : raw).replace(/\s+/g, '');
  if (!base64) {
    throw Object.assign(new Error('收款截图数据为空'), { statusCode: 400 });
  }

  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    throw Object.assign(new Error('收款截图无法解析'), { statusCode: 400 });
  }

  if (!buffer.length) {
    throw Object.assign(new Error('收款截图数据为空'), { statusCode: 400 });
  }
  if (buffer.length > MAX_SCREENSHOT_BYTES) {
    throw Object.assign(new Error('收款截图过大，请压缩后再上传（上限约 2.5MB）'), {
      statusCode: 400,
    });
  }

  const detected = detectImageMime(buffer);
  if (!detected) {
    throw Object.assign(new Error('收款截图仅支持 PNG / JPG / WebP 图片'), { statusCode: 400 });
  }
  if (declaredMime && declaredMime !== detected && !(declaredMime === 'image/jpeg' && detected === 'image/jpeg')) {
    throw Object.assign(new Error('收款截图类型与文件内容不一致'), { statusCode: 400 });
  }

  return {
    buffer,
    mimeType: detected,
    ext: ALLOWED_SCREENSHOT_MIME[detected],
  };
}

function sanitizeFolderName(raw, fallback) {
  let name = String(raw || '').trim();
  name = name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, '-');
  name = name.replace(/\.\.+/g, '.');
  name = name.replace(/\s+/g, ' ').trim();
  name = name.replace(/^[.\-\s]+|[.\-\s]+$/g, '');
  if (name.length > MAX_FOLDER_NAME_LENGTH) {
    name = name.slice(0, MAX_FOLDER_NAME_LENGTH).replace(/[.\-\s]+$/g, '');
  }
  if (!name || name === '.' || name === '..') return fallback;
  return name;
}

function deliveryEmailFolderName(email) {
  const lower = String(email || '')
    .trim()
    .toLowerCase();
  if (!lower) return '';
  return sanitizeFolderName(lower, '');
}

function unassignedOrderFolderName(orderId) {
  const raw = String(orderId || '').trim();
  if (!raw) return UNKNOWN_ORDER_FOLDER;
  return safeRecordId(raw);
}

function isValidCalendarDate(day, month, year) {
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

function currentBillingMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BILLING_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return `${year}-${month}`;
}

function billingMonthKey(startDate, now = new Date()) {
  const raw = String(startDate || '').trim();
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);
    if (isValidCalendarDate(day, month, year)) {
      return `${year}-${String(month).padStart(2, '0')}`;
    }
  }
  return currentBillingMonth(now);
}

function safeRecordId(recordId) {
  return (
    String(recordId || 'shot')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 40) || 'shot'
  );
}

function screenshotKindToken(kind) {
  const raw = String(kind || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
  return raw.slice(0, 20);
}

function screenshotPlanToken(plan) {
  let raw = String(plan || '').trim();
  if (!raw) return '';
  raw = raw.replace(/\s+/g, '-');
  raw = raw.replace(/[^A-Za-z0-9._-]/g, '');
  raw = raw.replace(/-+/g, '-').replace(/^[.\-_]+|[.\-_]+$/g, '');
  return raw.slice(0, 40);
}

function resolveScreenshotPlan(data = {}) {
  const detail = String(data.planDetail || '').trim();
  if (detail) return detail;
  return String(data.plan || '').trim();
}

const SCREENSHOT_PROVIDERS = ['Claude', 'ChatGPT', 'Gemini', 'Grok', 'TBD'];

/**
 * Provider (购买方案) token for NEW screenshot filenames, e.g. Claude / ChatGPT.
 * Returns '' when unknown so legacy-style names are produced unchanged.
 */
function screenshotProviderToken(provider) {
  const raw = String(provider || '').trim();
  if (!raw) return '';
  const known = SCREENSHOT_PROVIDERS.find((item) => item.toLowerCase() === raw.toLowerCase());
  return screenshotPlanToken(known || raw);
}

/**
 * Resolve the provider for a screenshot payload:
 * explicit `provider`, else `plan` when it names a provider (order records store
 * 购买方案 in `plan`). Transaction payloads pass `provider` separately because
 * their `plan` holds the 具体计划.
 */
function resolveScreenshotProvider(data = {}) {
  const explicit = String(data.provider || '').trim();
  if (explicit) return explicit;
  const plan = String(data.plan || '').trim();
  if (SCREENSHOT_PROVIDERS.some((item) => item.toLowerCase() === plan.toLowerCase())) return plan;
  return '';
}

function buildScreenshotFileName({
  startDate,
  recordId,
  ext,
  now = new Date(),
  timestamp,
  rand,
  kind,
  plan,
  provider,
} = {}) {
  const month = billingMonthKey(startDate, now);
  const stamp = timestamp != null ? String(timestamp) : String(Date.now());
  const suffix = rand || crypto.randomBytes(4).toString('hex');
  const safeExt = String(ext || 'jpg').replace(/[^A-Za-z0-9]/g, '') || 'jpg';
  const kindToken = screenshotKindToken(kind);
  const providerToken = screenshotProviderToken(provider);
  const planToken = screenshotPlanToken(plan);
  const parts = [month];
  if (kindToken) parts.push(kindToken);
  if (providerToken) parts.push(providerToken);
  if (planToken && planToken.toLowerCase() !== providerToken.toLowerCase()) parts.push(planToken);
  return `${parts.join('-')}_${safeRecordId(recordId)}_${stamp}_${suffix}.${safeExt}`;
}

function resolveScreenshotOrderId(data = {}, recordId = '') {
  return String(data.orderId || data.id || recordId || '').trim();
}

function buildScreenshotRelativePath(
  data = {},
  { recordId = '', ext = 'jpg', now = new Date(), kind = '' } = {}
) {
  const fileName = buildScreenshotFileName({
    startDate: data.startDate,
    recordId,
    ext,
    now,
    kind,
    plan: resolveScreenshotPlan(data),
    provider: resolveScreenshotProvider(data),
  });
  const deliveryFolder = deliveryEmailFolderName(data.deliveryEmail);
  if (deliveryFolder) {
    return `${deliveryFolder}/${fileName}`;
  }
  return `${UNASSIGNED_FOLDER}/${unassignedOrderFolderName(resolveScreenshotOrderId(data, recordId))}/${fileName}`;
}

function isSafeScreenshotFileName(fileName) {
  return /^[A-Za-z0-9._-]{1,120}$/.test(String(fileName || ''));
}

function isSafeScreenshotPathSegment(segment) {
  const value = String(segment || '');
  if (!value || value === '.' || value === '..') return false;
  if (value.length > 120) return false;
  if (/[/\\\u0000]/.test(value)) return false;
  return /^[\p{L}\p{N} @._+\-]+$/u.test(value);
}

function decodeScreenshotRelativePath(relativePath) {
  const raw = String(relativePath || '').trim();
  if (!raw) return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return '';
  }
  return decoded.replace(/\\/g, '/');
}

function isSafeScreenshotRelativePath(relativePath) {
  const decoded = decodeScreenshotRelativePath(relativePath);
  if (!decoded || decoded.startsWith('/') || decoded.includes('..')) return false;
  const segments = decoded.split('/');
  if (segments.length === 1) {
    return isSafeScreenshotFileName(segments[0]);
  }
  if (segments.length === 2) {
    return isSafeScreenshotPathSegment(segments[0]) && isSafeScreenshotFileName(segments[1]);
  }
  if (segments.length !== 3) return false;
  return (
    isSafeScreenshotPathSegment(segments[0]) &&
    isSafeScreenshotPathSegment(segments[1]) &&
    isSafeScreenshotFileName(segments[2])
  );
}

function encodeScreenshotRelativePath(relativePath) {
  return String(relativePath || '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function screenshotRelativePathFromUrl(url) {
  const value = String(url || '').trim();
  if (!value.startsWith(SCREENSHOT_URL_PREFIX)) return '';
  const relativePath = decodeScreenshotRelativePath(value.slice(SCREENSHOT_URL_PREFIX.length));
  return isSafeScreenshotRelativePath(relativePath) ? relativePath : '';
}

function screenshotFileNameFromUrl(url) {
  const relativePath = screenshotRelativePathFromUrl(url);
  if (!relativePath) return '';
  const segments = relativePath.split('/');
  return segments[segments.length - 1] || '';
}

function screenshotUrlFromRelativePath(relativePath) {
  return `${SCREENSHOT_URL_PREFIX}${encodeScreenshotRelativePath(relativePath)}`;
}

class LocalScreenshotStore {
  constructor(dirPath) {
    this.dirPath = dirPath;
  }

  ensureDir(targetDir = this.dirPath) {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
  }

  save(payload, { recordId = '', kind = '' } = {}) {
    const decoded = decodeScreenshotPayload(payload);
    if (!decoded) return '';
    this.ensureDir();
    const relativePath = buildScreenshotRelativePath(payload, {
      recordId,
      ext: decoded.ext,
      kind,
    });
    if (!isSafeScreenshotRelativePath(relativePath)) {
      throw Object.assign(new Error('收款截图保存路径无效'), { statusCode: 400 });
    }
    const destPath = this.resolveDestination(relativePath);
    if (!destPath) {
      throw Object.assign(new Error('收款截图保存路径无效'), { statusCode: 400 });
    }
    this.ensureDir(path.dirname(destPath));
    fs.writeFileSync(destPath, decoded.buffer);
    return screenshotUrlFromRelativePath(relativePath);
  }

  resolveDestination(relativePath) {
    if (!isSafeScreenshotRelativePath(relativePath)) return null;
    const decoded = decodeScreenshotRelativePath(relativePath);
    const segments = decoded.split('/');
    const root = path.resolve(this.dirPath);
    const resolved = path.resolve(root, ...segments);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
    return resolved;
  }

  resolveFile(relativePath) {
    const resolved = this.resolveDestination(relativePath);
    if (!resolved) return null;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
    return resolved;
  }
}

function applyLocalScreenshotUpload(data, screenshotStore, { existingUrl = '', recordId = '' } = {}) {
  const next = { ...data };
  if (next.paymentScreenshotData) {
    next.paymentScreenshot = screenshotStore.save(next, { recordId, kind: 'initial' });
  } else if (!next.paymentScreenshot) {
    next.paymentScreenshot = existingUrl || '';
  }
  delete next.paymentScreenshotData;
  delete next.paymentScreenshotMime;
  delete next.paymentScreenshotFileName;
  return next;
}

module.exports = {
  ALLOWED_SCREENSHOT_MIME,
  MAX_SCREENSHOT_BYTES,
  SCREENSHOT_URL_PREFIX,
  UNASSIGNED_FOLDER,
  UNKNOWN_ORDER_FOLDER,
  BILLING_TIME_ZONE,
  detectImageMime,
  decodeScreenshotPayload,
  sanitizeFolderName,
  deliveryEmailFolderName,
  unassignedOrderFolderName,
  billingMonthKey,
  currentBillingMonth,
  screenshotKindToken,
  screenshotPlanToken,
  screenshotProviderToken,
  resolveScreenshotProvider,
  resolveScreenshotPlan,
  buildScreenshotFileName,
  buildScreenshotRelativePath,
  isSafeScreenshotFileName,
  isSafeScreenshotPathSegment,
  isSafeScreenshotRelativePath,
  screenshotFileNameFromUrl,
  screenshotRelativePathFromUrl,
  screenshotUrlFromRelativePath,
  LocalScreenshotStore,
  applyLocalScreenshotUpload,
};
