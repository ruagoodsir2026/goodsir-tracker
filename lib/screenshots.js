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

function isSafeScreenshotFileName(fileName) {
  return /^[A-Za-z0-9._-]{1,120}$/.test(String(fileName || ''));
}

function screenshotFileNameFromUrl(url) {
  const value = String(url || '').trim();
  if (!value.startsWith(SCREENSHOT_URL_PREFIX)) return '';
  const fileName = value.slice(SCREENSHOT_URL_PREFIX.length);
  return isSafeScreenshotFileName(fileName) ? fileName : '';
}

class LocalScreenshotStore {
  constructor(dirPath) {
    this.dirPath = dirPath;
  }

  ensureDir() {
    if (!fs.existsSync(this.dirPath)) {
      fs.mkdirSync(this.dirPath, { recursive: true });
    }
  }

  save(payload, { recordId = '' } = {}) {
    const decoded = decodeScreenshotPayload(payload);
    if (!decoded) return '';
    this.ensureDir();
    const stamp = Date.now().toString(36);
    const rand = crypto.randomBytes(4).toString('hex');
    const safeId = String(recordId || 'shot')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 40) || 'shot';
    const fileName = `${safeId}-${stamp}-${rand}.${decoded.ext}`;
    fs.writeFileSync(path.join(this.dirPath, fileName), decoded.buffer);
    return `${SCREENSHOT_URL_PREFIX}${fileName}`;
  }

  resolveFile(fileName) {
    if (!isSafeScreenshotFileName(fileName)) return null;
    const resolved = path.resolve(this.dirPath, fileName);
    if (!resolved.startsWith(path.resolve(this.dirPath))) return null;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
    return resolved;
  }
}

function applyLocalScreenshotUpload(data, screenshotStore, { existingUrl = '', recordId = '' } = {}) {
  const next = { ...data };
  if (next.paymentScreenshotData) {
    next.paymentScreenshot = screenshotStore.save(next, { recordId });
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
  detectImageMime,
  decodeScreenshotPayload,
  isSafeScreenshotFileName,
  screenshotFileNameFromUrl,
  LocalScreenshotStore,
  applyLocalScreenshotUpload,
};
