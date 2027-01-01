(() => {
  const OS = window.GoodSirOrderStatus;
  const GOODSIR_QUIPS = [
    '账目清爽，续费不漏。',
    '好先生提醒：记得看看 5 天内即将续费的账号。',
    '不确定价格或日期？先填 0 以后再改。',
    '交付后记得填好邮箱和账号状态（ON/OFF）。',
    '多人同时协作自动同步，修改冲突会主动提醒。',
  ];

  const PLAN_OPTIONS_MAP = {
    Claude: ['Pro', 'Max', 'Ultra'],
    Gemini: ['Pro', 'Ultra 5X', 'Ultra 20X'],
    ChatGPT: ['Plus', 'Pro 100', 'Pro 200', 'Pro 500'],
    Grok: ['Premium', 'Super', 'Ultra'],
    TBD: [],
  };

  const ALLOWED_PLANS = Object.keys(PLAN_OPTIONS_MAP);
  const ALLOWED_ACCOUNT_STATUS = ['ON', 'OFF'];

  const FIELD_LABELS = {
    name: 'Name/称号',
    email: 'Email',
    wechat: '微信号',
    telegram: 'Telegram账号',
    phone: '电话',
    plan: '购买方案',
    planDetail: '具体计划',
    price: '成交价',
    currency: '币种',
    paid: '是否支付',
    delivered: '是否交付',
    deliveryEmail: '交付号邮箱',
    accountStatus: '账号状态',
    startDate: '方案开始时间',
    nextRenewalDate: '下次续费时间',
    warrantyTier: 'Warranty Tier',
    paymentScreenshot: '收款截图',
    updatedBy: '操作人',
  };

  const SCREENSHOT_MAX_EDGE = 1600;
  const SCREENSHOT_MAX_BYTES = 900 * 1024;
  const ALLOWED_SCREENSHOT_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

  const PLAN_RANK = { TBD: 0, Grok: 1, ChatGPT: 2, Gemini: 3, Claude: 4 };
  const AUTO_REFRESH_INTERVAL_MS = 30000;
  const MIN_VISIBILITY_REFRESH_GAP_MS = 5000;
  const TOKEN_STORAGE_KEY = 'goodsir_auth_token';

  const runtimeConfig = window.GOODSIR_CONFIG || {};
  const isLocalHost =
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname === '::1';

  const DIRECT_APPS_SCRIPT_MODE =
    runtimeConfig.apiMode === 'apps-script' ||
    (runtimeConfig.apiMode !== 'node' && !isLocalHost);

  function getSavedToken() {
    try {
      return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  }

  function saveToken(token) {
    try {
      if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
      else localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  const state = {
    user: null,
    storage: null,
    activeTab: 'records',
    records: [],
    admins: [],
    sortField: null,
    sortDir: 'asc',
    filters: {
      search: '',
      plan: 'ALL',
      paid: 'ALL',
      delivered: 'ALL',
      upcomingRenewal: false,
    },
    editingUpdatedAt: null,
    conflictLatestRecord: null,
    deletingId: null,
    pendingScreenshots: {
      reg: null,
      tx: [],
      shutdown: [],
      shutdownNorefund: [],
    },
    originalAccountStatus: '',
    originalPaid: '',
    appendTxId: null,
    transactions: [],
    txSummaries: {},
    txOrderId: null,
    txTimeline: [],
    editingTxId: null,
    existingEditScreenshot: '',
    quipIndex: 0,
    lastSyncAt: 0,
    autoRefreshTimer: null,
    isLoadingRecords: false,
    pricing: null,
    isLoadingPricing: false,
    companyReceivedManualOverride: false,
    applyingAutoCompanyReceived: false,
    refundOffsetCashManual: false,
  };


  const $ = (id) => document.getElementById(id);

  function showToast(message, type = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    const icon = type === 'success' ? '✓' : type === 'error' ? '!' : '🎩';
    el.innerHTML = `<span>${icon}</span><span>${escapeHtml(message)}</span>`;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3000);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDateDDMMYYYY(date) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${date.getFullYear()}`;
  }

  function getTodayDDMMYYYY() {
    return formatDateDDMMYYYY(new Date());
  }

  function getTodayIsoDate() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  const TX_TYPE_LABELS = {
    Initial: '首付',
    Upgrade: '升级补差',
    Renewal: '续费',
    Refund: '退款',
  };

  function addOneMonthFromDDMMYYYY(baseValue) {
    let baseDate = new Date();
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(baseValue || '').trim());
    if (match && isValidStartDate(baseValue.trim())) {
      baseDate = new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
    }
    const targetDay = baseDate.getDate();
    const next = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 1);
    const maxDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(targetDay, maxDay));
    return formatDateDDMMYYYY(next);
  }

  function formatTimeHHMMSS(date = new Date()) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function isValidStartDate(value) {
    if (value === '0') return true;
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
    if (!match) return false;
    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);
    if (year < 1900 || year > 2199 || month < 1 || month > 12) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  }

  function isValidEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  function warrantyTierLabel(value) {
    if (value === 'Yes') return '包退款';
    if (value === 'No') return '不退款';
    return '未设置';
  }

  function screenshotHref(url) {
    return String(url || '').trim();
  }

  // --- Drive screenshot preview helpers (mirror lib/screenshotPreview.js) ---
  const DRIVE_FILE_ID_RE = /^[A-Za-z0-9_-]{10,}$/;

  function extractDriveFileId(url) {
    const raw = String(url || '').trim();
    if (!raw || !/^https?:\/\//i.test(raw)) return '';
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return '';
    }
    const host = parsed.hostname.toLowerCase();
    const isDriveHost =
      host === 'drive.google.com' ||
      host === 'docs.google.com' ||
      host === 'drive.usercontent.google.com' ||
      host === 'lh3.googleusercontent.com';
    if (!isDriveHost) return '';
    const pathMatch = /\/(?:file\/d|d)\/([A-Za-z0-9_-]{10,})/.exec(parsed.pathname);
    if (pathMatch && DRIVE_FILE_ID_RE.test(pathMatch[1])) return pathMatch[1];
    const queryId = parsed.searchParams.get('id');
    if (queryId && DRIVE_FILE_ID_RE.test(queryId)) return queryId;
    return '';
  }

  function drivePreviewFallbackUrls(fileId) {
    const id = String(fileId || '').trim();
    if (!DRIVE_FILE_ID_RE.test(id)) return [];
    return [
      `https://drive.google.com/thumbnail?id=${id}&sz=w1600`,
      `https://lh3.googleusercontent.com/d/${id}`,
    ];
  }

  function screenshotOriginalHref(url) {
    const raw = String(url || '').trim();
    const id = extractDriveFileId(raw);
    if (id) return `https://drive.google.com/file/d/${id}/view`;
    return raw;
  }

  const driveScreenshotCache = new Map();

  async function fetchDriveScreenshotDataUrl(fileId) {
    if (driveScreenshotCache.has(fileId)) return driveScreenshotCache.get(fileId);
    const data = await apiRequest('/api/screenshots/preview', {
      method: 'POST',
      body: JSON.stringify({ fileId }),
    });
    const dataUrl = data && typeof data.dataUrl === 'string' ? data.dataUrl : '';
    if (!dataUrl.startsWith('data:image/')) {
      throw new Error((data && data.message) || '截图加载失败');
    }
    driveScreenshotCache.set(fileId, dataUrl);
    return dataUrl;
  }

  function setScreenshotModalStatus(text) {
    const status = $('screenshot-modal-status');
    if (!status) return;
    status.textContent = text || '';
    status.classList.toggle('hidden', !text);
  }

  function loadImageWithFallbacks(img, sources, onAllFailed) {
    const queue = sources.slice();
    const tryNext = () => {
      const next = queue.shift();
      if (!next) {
        img.onerror = null;
        img.removeAttribute('src');
        if (onAllFailed) onAllFailed();
        return;
      }
      img.onerror = tryNext;
      img.onload = () => {
        img.onerror = null;
      };
      img.src = next;
    };
    tryNext();
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(new Error('读取截图失败'));
      reader.readAsDataURL(blob);
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), type, quality);
    });
  }

  async function compressScreenshotFile(file) {
    if (!file) throw new Error('请选择收款截图');
    const type = String(file.type || '').toLowerCase();
    if (!ALLOWED_SCREENSHOT_TYPES.includes(type) && type !== 'image/jpg') {
      throw new Error('收款截图仅支持 PNG / JPG / WebP 图片');
    }
    if (file.size > 8 * 1024 * 1024) {
      throw new Error('收款截图过大，请选择 8MB 以内的图片');
    }

    const bitmap = await createImageBitmap(file);
    let width = bitmap.width;
    let height = bitmap.height;
    const maxEdge = Math.max(width, height);
    if (maxEdge > SCREENSHOT_MAX_EDGE) {
      const scale = SCREENSHOT_MAX_EDGE / maxEdge;
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, width, height);
    if (bitmap.close) bitmap.close();

    let quality = 0.82;
    let blob = await canvasToBlob(canvas, 'image/jpeg', quality);
    while (blob && blob.size > SCREENSHOT_MAX_BYTES && quality > 0.5) {
      quality -= 0.1;
      blob = await canvasToBlob(canvas, 'image/jpeg', quality);
    }
    if (!blob) throw new Error('收款截图压缩失败，请换一张图片重试');
    if (blob.size > 2.4 * 1024 * 1024) {
      throw new Error('收款截图压缩后仍然过大，请换一张更小的图片');
    }

    const dataBase64 = await blobToBase64(blob);
    return {
      mimeType: 'image/jpeg',
      fileName: String(file.name || 'payment-screenshot.jpg').replace(/\.[^.]+$/, '') + '.jpg',
      dataBase64,
      previewUrl: URL.createObjectURL(blob),
    };
  }

  function renderScreenshotPreview(prefix, previewUrl, existingUrl) {
    const box = $(`${prefix}-screenshot-preview-box`);
    const img = $(`${prefix}-screenshot-preview`);
    const link = $(`${prefix}-screenshot-link`);
    if (!box || !img) return;
    const src = previewUrl || existingUrl || '';
    if (!src) {
      box.classList.add('hidden');
      img.removeAttribute('src');
      if (link) link.classList.add('hidden');
      return;
    }
    img.src = src;
    box.classList.remove('hidden');
    if (link) {
      if (existingUrl && !previewUrl) {
        link.href = existingUrl;
        link.classList.remove('hidden');
      } else {
        link.classList.add('hidden');
      }
    }
  }

  function txScreenshotUrls(tx) {
    if (!tx) return [];
    if (Array.isArray(tx.screenshotUrls) && tx.screenshotUrls.length) {
      return tx.screenshotUrls.filter(Boolean);
    }
    const raw = String(tx.screenshotUrl || '').trim();
    if (!raw) return [];
    if (raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map((item) => String(item || '').trim()).filter(Boolean);
      } catch {
        // Fall through to newline parsing.
      }
    }
    return raw.split(/\n+/).map((item) => item.trim()).filter(Boolean);
  }

  function renderTxShotChips(tx) {
    const urls = txScreenshotUrls(tx);
    if (!urls.length) return '<span class="cell-muted">无截图</span>';
    return `<div class="tx-shot-chip-row">${urls
      .map(
        (url, idx) =>
          `<button type="button" class="tx-shot-chip" data-view-screenshot="${escapeHtml(url)}">截图 ${idx + 1}</button>`
      )
      .join('')}</div>`;
  }

  function renderTxPendingPreviews() {
    const box = $('tx-screenshot-preview-box');
    const clearBtn = $('tx-clear-screenshots');
    const pending = Array.isArray(state.pendingScreenshots.tx) ? state.pendingScreenshots.tx : [];
    if (!box) return;
    if (!pending.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      if (clearBtn) clearBtn.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    if (clearBtn) clearBtn.classList.remove('hidden');
    box.innerHTML = pending
      .map(
        (shot, idx) => `
          <div class="tx-shot-preview">
            <img src="${escapeHtml(shot.previewUrl)}" alt="截图 ${idx + 1} 预览" />
            <button type="button" data-remove-tx-shot="${idx}">移除</button>
          </div>`
      )
      .join('');
  }

  function clearPendingTxScreenshots() {
    const pending = Array.isArray(state.pendingScreenshots.tx) ? state.pendingScreenshots.tx : [];
    pending.forEach((shot) => {
      if (shot && shot.previewUrl) URL.revokeObjectURL(shot.previewUrl);
    });
    state.pendingScreenshots.tx = [];
    const input = $('tx-screenshot');
    if (input) input.value = '';
    renderTxPendingPreviews();
  }

  async function addPendingTxScreenshots(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const pending = Array.isArray(state.pendingScreenshots.tx) ? state.pendingScreenshots.tx : [];
    if (pending.length + files.length > 8) {
      showToast('每笔流水最多 8 张截图', 'error');
      return;
    }
    try {
      for (const file of files) {
        pending.push(await compressScreenshotFile(file));
      }
      state.pendingScreenshots.tx = pending;
      renderTxPendingPreviews();
      clearScreenshotFieldError('tx');
    } catch (err) {
      showToast(err.message || '截图处理失败', 'error');
    }
  }

  function clearPendingScreenshot(prefix, { keepExisting = false } = {}) {
    if (prefix === 'tx') {
      clearPendingTxScreenshots();
      return;
    }
    const pending = state.pendingScreenshots[prefix];
    if (pending && pending.previewUrl) {
      URL.revokeObjectURL(pending.previewUrl);
    }
    state.pendingScreenshots[prefix] = null;
    const input = $(`${prefix}-screenshot`);
    if (input) input.value = '';
    renderScreenshotPreview(prefix, '', keepExisting ? state.existingEditScreenshot : '');
  }

  async function handleScreenshotFileChange(prefix, file) {
    if (!file) {
      clearPendingScreenshot(prefix);
      return;
    }
    try {
      const compressed = await compressScreenshotFile(file);
      const previous = state.pendingScreenshots[prefix];
      if (previous && previous.previewUrl) URL.revokeObjectURL(previous.previewUrl);
      state.pendingScreenshots[prefix] = compressed;
      renderScreenshotPreview(prefix, compressed.previewUrl, '');
      clearScreenshotFieldError(prefix);
      if (prefix === 'reg') updatePreviewSlip();
    } catch (err) {
      clearPendingScreenshot(prefix);
      showToast(err.message || '截图处理失败', 'error');
    }
  }

  let screenshotModalRequestSeq = 0;

  async function openScreenshotModal(url) {
    const href = screenshotHref(url);
    if (!href) return;
    const seq = ++screenshotModalRequestSeq;
    const img = $('screenshot-modal-image');
    const link = $('screenshot-modal-link');
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('src');
    // Keep the original-image link pointing at the Drive viewer page (or the stored URL).
    link.href = screenshotOriginalHref(href);
    $('screenshot-modal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    setScreenshotModalStatus('');

    const fileId = extractDriveFileId(href);
    if (!fileId) {
      // Local uploads (/uploads/...), data: or blob: URLs load directly.
      loadImageWithFallbacks(img, [href], () => setScreenshotModalStatus('截图加载失败，可点击下方「在新窗口打开原图」。'));
      return;
    }

    // Drive files are private: ask the authenticated backend for the bytes.
    setScreenshotModalStatus('正在加载截图...');
    try {
      const dataUrl = await fetchDriveScreenshotDataUrl(fileId);
      if (seq !== screenshotModalRequestSeq) return;
      img.src = dataUrl;
      setScreenshotModalStatus('');
      return;
    } catch (err) {
      if (seq !== screenshotModalRequestSeq) return;
      if (err && err.status === 401) return;
    }
    // Fallback for publicly shared Drive files only.
    loadImageWithFallbacks(img, drivePreviewFallbackUrls(fileId), () => {
      if (seq !== screenshotModalRequestSeq) return;
      setScreenshotModalStatus(
        '截图无法在应用内显示。若后端尚未更新到支持截图预览的版本，请先部署最新 Apps Script；也可点击下方「在新窗口打开原图」。'
      );
    });
    img.addEventListener(
      'load',
      () => {
        if (seq === screenshotModalRequestSeq && img.getAttribute('src')) setScreenshotModalStatus('');
      },
      { once: true }
    );
  }

  function renderScreenshotCell(url) {
    const href = screenshotHref(url);
    if (!href) return `<span class="cell-muted">—</span>`;
    return `<button type="button" class="screenshot-thumb-btn" data-view-screenshot="${escapeHtml(href)}" title="查看收款截图">查看截图</button>`;
  }

  function parseDateForSort(value) {
    if (!value || value === '0') return null;
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(value).trim());
    if (!match) return null;
    return Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
  }

  /**
   * Returns local calendar day difference from today (0 = today, 1 = tomorrow, 5 = in 5 days).
   * Returns null if date is "0" or invalid.
   */
  function getRenewalDaysDiff(nextRenewalDate) {
    const str = String(nextRenewalDate || '').trim();
    if (!str || str === '0') return null;
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(str);
    if (!match || !isValidStartDate(str)) return null;
    const now = new Date();
    const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const targetUtc = Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
    return Math.round((targetUtc - todayUtc) / 86400000);
  }

  function isUpcomingRenewal(record) {
    const diff = getRenewalDaysDiff(record.nextRenewalDate);
    return diff !== null && diff >= 0 && diff <= 5;
  }

  function renderRenewalBadgeHtml(nextRenewalDate) {
    const diff = getRenewalDaysDiff(nextRenewalDate);
    if (diff === null || diff < 0 || diff > 5) return '';
    const text = diff === 0 ? '今天续费' : `剩 ${diff} 天`;
    return `<span class="renewal-soon-tag">${text}</span>`;
  }

  function formatPrice(price) {
    const num = Number(price);
    if (!Number.isFinite(num)) return '0';
    return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  async function copyToClipboard(text, label) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const tmp = document.createElement('textarea');
        tmp.value = text;
        tmp.style.position = 'fixed';
        tmp.style.opacity = '0';
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand('copy');
        tmp.remove();
      }
      showToast(`已复制${label}：${text}`, 'success');
    } catch {
      showToast('复制失败，请手动长按复制', 'error');
    }
  }

  // --- API Layer (Node.js Local OR Direct Google Apps Script) ---
  async function callAppsScriptDirect(url, options = {}) {
    if (!runtimeConfig.appsScriptUrl) {
      throw new Error(
        '尚未配置后端连接地址：请在 GitHub 仓库 Settings → Secrets and variables → Actions 中添加 APPS_SCRIPT_URL 并重新部署。'
      );
    }
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : {};
    const token = getSavedToken();

    let payload = null;
    if (url === '/api/auth/me' && method === 'GET') {
      if (!token) return { ok: true, authenticated: false };
      payload = { action: 'me', token };
    } else if (url === '/api/auth/login' && method === 'POST') {
      payload = { action: 'login', username: body.username, password: body.password };
    } else if (url === '/api/auth/logout' && method === 'POST') {
      saveToken('');
      return { ok: true, message: '已退出登录' };
    } else if (url === '/api/screenshots/preview' && method === 'POST') {
      payload = { action: 'getScreenshotData', token, fileId: body.fileId };
    } else if (url === '/api/pricing' && method === 'GET') {
      payload = { action: 'getPricing', token };
    } else if ((url === '/api/transactions' || url.startsWith('/api/transactions?')) && method === 'GET') {
      const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
      const orderId = new URLSearchParams(query).get('orderId') || '';
      payload = { action: 'getTransactions', token, orderId };
    } else if (url === '/api/transactions' && method === 'POST') {
      payload = { action: 'addTransaction', token, data: body };
    } else if (/^\/api\/transactions\/([^/]+)$/.test(url) && method === 'PUT') {
      const id = decodeURIComponent(url.match(/^\/api\/transactions\/([^/]+)$/)[1]);
      payload = { action: 'updateTransaction', token, id, data: body };
    } else if (/^\/api\/transactions\/([^/]+)$/.test(url) && method === 'DELETE') {
      const id = decodeURIComponent(url.match(/^\/api\/transactions\/([^/]+)$/)[1]);
      payload = { action: 'deleteTransaction', token, id };
    } else if (url === '/api/records' && method === 'GET') {
      payload = { action: 'listRecords', token };
    } else if (url === '/api/records' && method === 'POST') {
      payload = { action: 'createRecord', token, data: body };
    } else if (/^\/api\/records\/([^/]+)$/.test(url) && method === 'PUT') {
      const id = decodeURIComponent(url.match(/^\/api\/records\/([^/]+)$/)[1]);
      payload = {
        action: 'updateRecord',
        token,
        id,
        data: body,
        expectedUpdatedAt: body.expectedUpdatedAt || null,
      };
    } else if (/^\/api\/records\/([^/]+)$/.test(url) && method === 'DELETE') {
      const id = decodeURIComponent(url.match(/^\/api\/records\/([^/]+)$/)[1]);
      payload = { action: 'deleteRecord', token, id };
    } else if (url === '/api/admins' && method === 'GET') {
      payload = { action: 'listAdmins', token };
    } else if (url === '/api/admins' && method === 'POST') {
      payload = {
        action: 'addAdmin',
        token,
        username: body.username,
        password: body.password,
      };
    } else if (/^\/api\/admins\/([^/]+)$/.test(url) && method === 'DELETE') {
      const username = decodeURIComponent(url.match(/^\/api\/admins\/([^/]+)$/)[1]);
      payload = { action: 'removeAdmin', token, username };
    } else {
      throw new Error(`不支持的接口: ${method} ${url}`);
    }

    const res = await fetch(runtimeConfig.appsScriptUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
    });

    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('无法解析 Google Sheet 返回数据，请确认 Apps Script 已更新并部署为最新版本。');
    }

    if (payload.action === 'login' && data.ok && data.token) {
      saveToken(data.token);
    }

    const status = data.status || (data.ok === false ? 400 : res.status);
    if (status === 401 && url !== '/api/auth/login') {
      saveToken('');
      enterLoginView();
      throw new Error(data.message || '登录已过期，请重新登录');
    }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.message || `请求失败 (${status})`);
      err.errors = data.errors;
      err.status = status;
      err.code = data.code;
      err.currentRecord = data.currentRecord;
      throw err;
    }
    return data;
  }

  async function apiRequest(url, options = {}) {
    if (DIRECT_APPS_SCRIPT_MODE) {
      return callAppsScriptDirect(url, options);
    }
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && url !== '/api/auth/login') {
      enterLoginView();
      throw new Error(data.message || '登录已过期，请重新登录');
    }
    if (!res.ok) {
      const err = new Error(data.message || `请求失败 (${res.status})`);
      err.errors = data.errors;
      err.status = res.status;
      err.code = data.code;
      err.currentRecord = data.currentRecord;
      throw err;
    }
    return data;
  }

  // --- Auto-Refresh Lifecycle ---
  function startAutoRefresh() {
    stopAutoRefresh();
    state.autoRefreshTimer = setInterval(() => {
      if (!state.user || document.visibilityState !== 'visible') return;
      loadRecords({ silent: true });
    }, AUTO_REFRESH_INTERVAL_MS);
  }

  function stopAutoRefresh() {
    if (state.autoRefreshTimer) {
      clearInterval(state.autoRefreshTimer);
      state.autoRefreshTimer = null;
    }
  }

  function updateSyncTimestamp() {
    state.lastSyncAt = Date.now();
    const el = $('last-sync-text');
    if (el) {
      el.textContent = `已同步 ${formatTimeHHMMSS()}`;
    }
  }

  // --- View Switching ---
  function enterLoginView() {
    stopAutoRefresh();
    state.user = null;
    ['edit-modal', 'delete-modal', 'sheets-modal', 'admins-modal', 'screenshot-modal', 'pricing-modal', 'transactions-modal'].forEach(closeModal);
    $('app-view').classList.add('hidden');
    $('login-view').classList.remove('hidden');
    $('login-password').value = '';
    setTimeout(() => $('login-username').focus(), 40);
  }

  function enterAppView(user, storage) {
    state.user = user;
    state.storage = storage;
    $('current-admin-name').textContent = user.username;
    applyDefaultTakeCommission();
    syncCompanyReceivedField();
    renderStorageStatus(storage);
    $('login-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    switchTab(DEFAULT_LANDING_TAB);
    updatePreviewSlip();
    loadRecords();
    loadPricing();
    startAutoRefresh();
  }

  const DEFAULT_LANDING_TAB = 'records';

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.menu-btn, .bottom-nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    $('panel-register').classList.toggle('hidden', tabName !== 'register');
    $('panel-register').classList.toggle('active', tabName === 'register');
    $('panel-records').classList.toggle('hidden', tabName !== 'records');
    $('panel-records').classList.toggle('active', tabName === 'records');

    window.scrollTo({ top: 0, behavior: 'instant' });

    if (tabName === 'records') {
      renderRecordsTable();
      if (Date.now() - state.lastSyncAt > MIN_VISIBILITY_REFRESH_GAP_MS) {
        loadRecords({ silent: true });
      }
    }
  }

  function renderStorageStatus(storage) {
    if (!storage) return;
    const btn = $('storage-status-btn');
    const txt = $('storage-status-text');
    btn.classList.toggle('status-sheets', storage.mode === 'sheets');
    btn.classList.toggle('status-local', storage.mode !== 'sheets');
    txt.textContent = storage.mode === 'sheets' ? 'Google Sheets' : '本地模式';

    const banner = $('sheets-status-banner');
    banner.classList.toggle('is-connected', storage.mode === 'sheets');
    banner.innerHTML = `
      <div><strong>当前模式：</strong>${escapeHtml(storage.label)}</div>
      <div style="margin-top:6px;">${escapeHtml(storage.message)}</div>
      <div style="margin-top:6px;color:var(--green);font-weight:700;">并发保护：${escapeHtml(storage.concurrencyProtection || '写操作串行锁 + 冲突检测已启用')}</div>
      ${
        storage.sheetIdPreview
          ? `<div style="margin-top:6px;font-family:var(--font-mono);font-size:0.82rem;">来源: ${escapeHtml(storage.sheetIdPreview)} · 工作表: ${escapeHtml(storage.sheetName)}</div>`
          : `<div style="margin-top:6px;font-family:var(--font-mono);font-size:0.82rem;">本地数据文件: ${escapeHtml(storage.storagePath || 'data/records.json')}</div>`
      }
    `;
  }

  // --- Auth Logic ---
  async function checkSession() {
    try {
      const data = await apiRequest('/api/auth/me', { method: 'GET' });
      if (data.authenticated) {
        enterAppView(data.user, data.storage);
      } else {
        enterLoginView();
      }
    } catch {
      enterLoginView();
    }
  }

  async function handleLoginSubmit(e) {
    e.preventDefault();
    const errorBox = $('login-error');
    const submitBtn = $('login-submit-btn');
    errorBox.classList.add('hidden');

    const username = $('login-username').value.trim();
    const password = $('login-password').value;

    if (!username || !password) {
      errorBox.textContent = '请输入账号和密码';
      errorBox.classList.remove('hidden');
      return;
    }

    submitBtn.disabled = true;
    try {
      const data = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      showToast(data.message || '登录成功', 'success');
      enterAppView(data.user, data.storage);
    } catch (err) {
      errorBox.textContent = err.message || '账号或密码错误';
      errorBox.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  }

  async function handleLogout() {
    try {
      const data = await apiRequest('/api/auth/logout', { method: 'POST' });
      showToast(data.message || '已退出登录', 'info');
    } catch {
      // ignore
    }
    enterLoginView();
  }

  // --- Admin Accounts Management ---
  async function openAdminsModal() {
    $('add-admin-error').classList.add('hidden');
    $('add-admin-form').reset();
    $('admins-modal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    await loadAdmins();
  }

  async function loadAdmins() {
    const listEl = $('admins-list');
    listEl.innerHTML = `<div class="muted-note">正在加载管理员列表...</div>`;
    try {
      const data = await apiRequest('/api/admins', { method: 'GET' });
      state.admins = Array.isArray(data.admins) ? data.admins : [];
      renderAdminsList();
    } catch (err) {
      listEl.innerHTML = `<div class="form-alert">${escapeHtml(err.message || '加载失败')}</div>`;
    }
  }

  function renderAdminsList() {
    const listEl = $('admins-list');
    const current = state.user ? state.user.username.toLowerCase() : '';
    listEl.innerHTML = state.admins
      .map((a) => {
        const isCurrent = a.username.toLowerCase() === current;
        const sourceTag =
          a.source === 'env'
            ? `<span class="admin-source-tag">内置</span>`
            : `<span class="admin-source-tag">新增${a.createdBy ? ` · ${escapeHtml(a.createdBy)}` : ''}</span>`;
        const currentTag = isCurrent
          ? `<span class="admin-source-tag admin-source-current">当前登录</span>`
          : '';
        const deleteBtn =
          a.source === 'dynamic' && !isCurrent
            ? `<button type="button" class="btn btn-danger btn-xs" data-delete-admin="${escapeHtml(a.username)}">移除</button>`
            : '';
        return `
          <div class="admin-row-item">
            <div class="admin-row-info">
              <span>🎩</span>
              <span class="admin-row-name">${escapeHtml(a.username)}</span>
              ${currentTag}
              ${sourceTag}
            </div>
            ${deleteBtn}
          </div>
        `;
      })
      .join('');
  }

  async function handleAddAdminSubmit(e) {
    e.preventDefault();
    const errBox = $('add-admin-error');
    const btn = $('add-admin-submit-btn');
    errBox.classList.add('hidden');

    const username = $('new-admin-username').value.trim();
    const password = $('new-admin-password').value;
    if (!username || password.length < 8) {
      errBox.textContent = !username ? '请填写用户名' : '为了安全，密码至少需要 8 位字符';
      errBox.classList.remove('hidden');
      return;
    }

    btn.disabled = true;
    try {
      const data = await apiRequest('/api/admins', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      $('add-admin-form').reset();
      showToast(data.message || '新增管理员成功', 'success');
      await loadAdmins();
    } catch (err) {
      errBox.textContent = err.message || '添加失败';
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleRemoveAdmin(username) {
    try {
      const data = await apiRequest(`/api/admins/${encodeURIComponent(username)}`, {
        method: 'DELETE',
      });
      showToast(data.message || '已移除管理员', 'info');
      await loadAdmins();
    } catch (err) {
      showToast(err.message || '移除失败', 'error');
    }
  }

  // --- Dynamic Plan Detail & Conditional Delivery Fields ---
  function renderPlanDetailControl(prefix, plan, currentValue = '') {
    const labelEl = $(`${prefix}-plan-detail-label`);
    const containerEl = $(`${prefix}-plan-detail-container`);
    if (!labelEl || !containerEl) return;

    const options = PLAN_OPTIONS_MAP[plan] || [];
    if (plan === 'TBD') {
      labelEl.innerHTML = '具体计划 / 备注（Comment） <span class="opt-badge">选填</span>';
      containerEl.innerHTML = `
        <textarea
          id="${prefix}-planDetail"
          name="planDetail"
          maxlength="300"
          placeholder="请输入待定方案说明或备注（如客户需求、意向等）"
        >${escapeHtml(currentValue)}</textarea>
      `;
      return;
    }

    labelEl.innerHTML = `具体计划（${escapeHtml(plan)}） <span class="req-badge">必填</span>`;
    const normalizedVal = plan === 'Grok' && currentValue === 'Preimum' ? 'Premium' : currentValue;
    const chosen = options.includes(normalizedVal) ? normalizedVal : options[0] || '';
    containerEl.innerHTML = `
      <div class="detail-selector" role="radiogroup" aria-label="${escapeHtml(plan)} 具体计划">
        ${options
          .map(
            (opt) => `
          <label class="detail-chip">
            <input type="radio" name="planDetail" value="${escapeHtml(opt)}" ${opt === chosen ? 'checked' : ''} />
            <span>${escapeHtml(opt)}</span>
          </label>
        `
          )
          .join('')}
      </div>
    `;
  }

  const PRICING_PROVIDERS = ['Claude', 'ChatGPT', 'Gemini', 'Grok'];

  // Fallback defaults used only when the live Pricing tab has no matching row.
  // Keyed by provider (购买方案) so e.g. Gemini "Pro" never inherits Claude "Pro".
  const DEFAULT_PROVIDER_PLAN_PRICES = {
    Claude: {
      Pro: { commission: 30, prices: { No: 249, Yes: 379 } },
      Max: { commission: 100, prices: { No: 1199, Yes: 1899 } },
      Ultra: { commission: 150, prices: { No: 2299, Yes: 3999 } },
    },
    ChatGPT: {
      Plus: { commission: 20, prices: { No: 199, Yes: 300 } },
      Business: { commission: 20, prices: { No: 299, Yes: 459 } },
      'Pro 100': { commission: 70, prices: { No: 1099, Yes: 1749 } },
      'Pro 200': { commission: 100, prices: { No: 1699, Yes: 2749 } },
      'Pro 500': { commission: 100, prices: { No: 4799, Yes: 7999 } },
    },
  };

  // Legacy bare-plan defaults (Claude), kept for backward compatibility.
  const DEFAULT_PLAN_COMMISSIONS = { Pro: 30, Max: 100, Ultra: 150 };
  const DEFAULT_PLAN_OFFICIAL_PRICES = {
    Pro: { No: 249, Yes: 379 },
    Max: { No: 1199, Yes: 1899 },
    Ultra: { No: 2299, Yes: 3999 },
  };

  function parsePricingMoney(value) {
    const raw = String(value ?? '')
      .replace(/[,，]/g, '')
      .trim();
    if (!raw || raw === '—' || raw === '-' || raw === '–') return null;
    const match = raw.match(/-?\d+(?:\.\d+)?/);
    if (!match) return null;
    const num = Number(match[0]);
    if (!Number.isFinite(num) || num < 0) return null;
    return Math.round(num * 100) / 100;
  }

  function headerLooksLikeCommission(header) {
    const text = String(header || '').toLowerCase();
    return text.includes('commission') || text.includes('提成') || text.includes('抽成');
  }

  function headerLooksLikePlan(header) {
    const text = String(header || '').toLowerCase();
    return text === 'plan' || text.includes('计划') || text.includes('方案') || text.includes('plan');
  }

  function headerLooksLikeNoWarrantyPrice(header) {
    const text = String(header || '').toLowerCase();
    if (headerLooksLikeCommission(header)) return false;
    return (
      text.includes('no warranty') ||
      text.includes('without warranty') ||
      text.includes('不退款')
    );
  }

  function headerLooksLikeYesWarrantyPrice(header) {
    const text = String(header || '').toLowerCase();
    if (headerLooksLikeCommission(header) || headerLooksLikeNoWarrantyPrice(header)) return false;
    return (
      text.includes('warranty') ||
      text.includes('包退款') ||
      text.includes('10-day') ||
      text.includes('50%')
    );
  }

  function normalizePricingKey(value) {
    return String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function canonicalProvider(value) {
    const key = normalizePricingKey(value);
    if (!key) return '';
    return PRICING_PROVIDERS.find((provider) => provider.toLowerCase() === key) || String(value ?? '').trim();
  }

  function detectProviderInText(text) {
    const value = String(text || '');
    for (const provider of PRICING_PROVIDERS) {
      if (new RegExp(provider, 'i').test(value)) return provider;
    }
    return '';
  }

  function normalizePlanDetailKey(detail) {
    return normalizePricingKey(detail)
      .replace(/\s*[（(]\s*(standalone|单买)\s*[)）]\s*$/i, '')
      .trim();
  }

  /**
   * Split a Pricing row label into { provider, planDetail }.
   * "Claude Pro" -> Claude / Pro; "Claude Ultra (Standalone)" -> Claude / Ultra;
   * "ChatGPT Pro 100" -> ChatGPT / Pro 100.
   * Bare legacy labels ("Pro", "Max", "Ultra") belong to the provider named in the
   * section title, or to Claude when the section names no provider.
   */
  function splitPricingPlanLabel(label, sectionTitle = '') {
    const raw = String(label ?? '').replace(/\s+/g, ' ').trim();
    if (!raw) return null;
    for (const provider of PRICING_PROVIDERS) {
      const match = new RegExp('^' + provider + '\\b[\\s:：·\\-–—]*(.*)$', 'i').exec(raw);
      if (match) {
        const detail = normalizePlanDetailKey(match[1]);
        return detail ? { provider, planDetail: detail } : null;
      }
    }
    const sectionProvider = detectProviderInText(sectionTitle);
    const detail = normalizePlanDetailKey(raw);
    if (!detail) return null;
    return { provider: sectionProvider || 'Claude', planDetail: detail };
  }

  function cloneDefaultPlanCatalog() {
    const catalog = {};
    for (const [provider, plans] of Object.entries(DEFAULT_PROVIDER_PLAN_PRICES)) {
      catalog[provider] = {};
      for (const [planDetail, entry] of Object.entries(plans)) {
        catalog[provider][planDetail] = {
          commission: entry.commission,
          prices: { ...entry.prices },
        };
      }
    }
    return catalog;
  }

  function findCatalogEntry(bucket, planDetail) {
    if (!bucket) return null;
    if (bucket[planDetail]) return bucket[planDetail];
    const wanted = normalizePlanDetailKey(planDetail);
    for (const [key, entry] of Object.entries(bucket)) {
      if (normalizePlanDetailKey(key) === wanted) return entry;
    }
    return null;
  }

  function extractPlanCatalog(pricing) {
    const catalog = cloneDefaultPlanCatalog();
    const sections = pricing && Array.isArray(pricing.sections) ? pricing.sections : [];
    for (const section of sections) {
      if (!section || (section.kind && section.kind !== 'table')) continue;
      const headers = Array.isArray(section.headers) ? section.headers : [];
      let planIdx = headers.findIndex(headerLooksLikePlan);
      if (planIdx < 0) planIdx = 0;
      const commissionIdx = headers.findIndex(headerLooksLikeCommission);
      const noWarrantyIdx = headers.findIndex(headerLooksLikeNoWarrantyPrice);
      const yesWarrantyIdx = headers.findIndex(headerLooksLikeYesWarrantyPrice);
      if (commissionIdx < 0 && noWarrantyIdx < 0 && yesWarrantyIdx < 0) continue;
      for (const row of section.rows || []) {
        const parsed = splitPricingPlanLabel(row && row[planIdx], section.title);
        if (!parsed) continue;
        if (!catalog[parsed.provider]) catalog[parsed.provider] = {};
        const bucket = catalog[parsed.provider];
        let key = Object.keys(bucket).find(
          (existing) => normalizePlanDetailKey(existing) === parsed.planDetail
        );
        if (!key) {
          key = parsed.planDetail;
          bucket[key] = { commission: null, prices: {} };
        }
        const entry = bucket[key];
        if (commissionIdx >= 0) {
          const commission = parsePricingMoney(row && row[commissionIdx]);
          if (commission !== null) entry.commission = commission;
        }
        if (noWarrantyIdx >= 0) {
          const noPrice = parsePricingMoney(row && row[noWarrantyIdx]);
          if (noPrice !== null) entry.prices.No = noPrice;
        }
        if (yesWarrantyIdx >= 0) {
          const yesPrice = parsePricingMoney(row && row[yesWarrantyIdx]);
          if (yesPrice !== null) entry.prices.Yes = yesPrice;
        }
      }
    }
    return catalog;
  }

  function extractPlanCommissions(pricing) {
    const catalog = extractPlanCatalog(pricing);
    const commissions = {};
    for (const [provider, bucket] of Object.entries(catalog)) {
      for (const [planDetail, entry] of Object.entries(bucket || {})) {
        if (entry && entry.commission !== null && entry.commission !== undefined) {
          commissions[provider + ' ' + planDetail] = entry.commission;
        }
      }
    }
    return commissions;
  }

  const FOUNDER_SALESPEOPLE = ['goodsir1', 'goodsir2'];

  /** goodsir1 / goodsir2 are founders and currently take no sales commission. */
  function isFounderSalesperson(username) {
    const name = String(username ?? '').trim().toLowerCase();
    return FOUNDER_SALESPEOPLE.includes(name);
  }

  /** Default of the 是否拿销售提成 toggle: founders 否, everyone else 是. */
  function defaultTakeCommission(username) {
    return !isFounderSalesperson(username);
  }

  function positiveMoneyOrNull(value) {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * Company net (公司实收) for a new paid order. Mirrors lib/pricing.js computeCompanyNet.
   *  - takeCommission === false: company keeps the customer selling price S (or official P if S blank).
   *  - takeCommission === true: floor = P - C; if 0 < S < P and (P - S) > C -> S; otherwise P - C.
   */
  function computeCompanyNet({ officialPrice, commission, sellingPrice, takeCommission } = {}) {
    const P = positiveMoneyOrNull(officialPrice);
    const cRaw =
      commission === null || commission === undefined || String(commission).trim() === ''
        ? null
        : Number(commission);
    const C = cRaw !== null && Number.isFinite(cRaw) && cRaw >= 0 ? cRaw : null;
    const S = positiveMoneyOrNull(sellingPrice);
    const takes = takeCommission !== false;

    if (!takes) {
      if (S !== null) return { amount: Math.round(S * 100) / 100, reason: 'no-commission-selling' };
      if (P !== null) return { amount: Math.round(P * 100) / 100, reason: 'no-commission-official' };
      return { amount: null, reason: 'unpriced' };
    }
    if (P === null || C === null) return { amount: null, reason: 'unpriced' };
    const floor = Math.max(0, Math.round((P - C) * 100) / 100);
    if (S !== null && S < P && P - S > C + 1e-9) {
      return { amount: Math.round(S * 100) / 100, reason: 'discount-exceeds-commission' };
    }
    return { amount: floor, reason: 'official-minus-commission' };
  }

  /** Read the 是否拿销售提成 toggle; falls back to the logged-in user's default. */
  function readTakeCommission() {
    const checked =
      typeof document !== 'undefined' && document.querySelector
        ? document.querySelector('#register-form input[name="takeCommission"]:checked')
        : null;
    if (checked) return checked.value === '是';
    return defaultTakeCommission(state.user && state.user.username);
  }

  /** Reset the 是否拿销售提成 toggle to the logged-in user's default. */
  function applyDefaultTakeCommission() {
    const take = defaultTakeCommission(state.user && state.user.username);
    const value = take ? '是' : '否';
    document
      .querySelectorAll('#register-form input[name="takeCommission"]')
      .forEach((input) => {
        input.checked = input.value === value;
      });
  }

  /**
   * Look up the official company net (official price - commission) by the composite
   * key (provider / 购买方案, planDetail / 具体计划, warrantyTier).
   * Returns null when the provider/plan has no price, so callers can clear stale values.
   */
  function lookupOfficialCompanyNet(provider, planDetail, warrantyTier) {
    const pricing = state.pricing;
    const providerKey = canonicalProvider(provider);
    if (!providerKey) return null;
    const detail = String(planDetail || '').trim();
    if (!detail) return null;
    const catalog = extractPlanCatalog(pricing);
    const providerBucketKey = Object.keys(catalog).find(
      (key) => normalizePricingKey(key) === normalizePricingKey(providerKey)
    );
    const entry = providerBucketKey ? findCatalogEntry(catalog[providerBucketKey], detail) : null;
    if (!entry) return null;
    const tier = warrantyTier === 'Yes' ? 'Yes' : warrantyTier === 'No' ? 'No' : '';
    if (!tier) return null;
    const officialPrice = entry.prices ? entry.prices[tier] : null;
    const commission = entry.commission;
    if (officialPrice === null || officialPrice === undefined) return null;
    if (commission === null || commission === undefined) return null;
    const companyReceivedAmount = Math.max(0, Math.round((officialPrice - commission) * 100) / 100);
    return {
      provider: providerBucketKey,
      planDetail: detail,
      warrantyTier: tier,
      officialPrice,
      commission,
      companyReceivedAmount,
    };
  }

  function formatHelperMoney(amount, currency) {
    const formatted = formatPrice(amount);
    if (!currency || currency === 'CNY') return `¥${formatted}`;
    return `${currency} ${formatted}`;
  }

  function syncCompanyReceivedField({ force = false } = {}) {
    const form = $('register-form');
    const input = $('reg-companyReceivedAmount');
    const badge = $('reg-company-received-badge');
    const helper = $('reg-company-received-helper');
    const recalcBtn = $('reg-recalc-company-received');
    const zeroBtn = $('reg-company-received-zero');
    const commissionGroup = $('reg-take-commission-group');
    if (!form || !input) return;

    const values = readFormValues(form);
    const paid = values.paid === '是';
    if (badge) {
      badge.textContent = paid ? '必填' : '选填';
      badge.className = paid ? 'req-badge' : 'opt-badge';
    }
    input.disabled = !paid;
    if (zeroBtn) zeroBtn.disabled = !paid;
    if (recalcBtn) recalcBtn.disabled = !paid;
    if (commissionGroup) {
      commissionGroup.classList.toggle('is-disabled', !paid);
      commissionGroup.querySelectorAll('input[name="takeCommission"]').forEach((el) => {
        el.disabled = !paid;
      });
    }
    if (!paid) {
      input.value = '';
      input.placeholder = '未支付时无需填写';
      if (helper) {
        helper.textContent = '未支付时无需填写公司实收首付。';
        helper.className = 'field-helper';
      }
      if (recalcBtn) recalcBtn.classList.add('hidden');
      return;
    }

    input.placeholder = '按定价与是否拿销售提成自动计算，特殊抵扣可改';
    const deal = lookupOfficialCompanyNet(values.plan, values.planDetail, values.warrantyTier);
    const takeCommission = readTakeCommission();
    const username = state.user && state.user.username;
    const founder = isFounderSalesperson(username);
    const currency = values.currency || 'CNY';
    const net = computeCompanyNet({
      officialPrice: deal ? deal.officialPrice : null,
      commission: deal ? deal.commission : null,
      sellingPrice: values.price,
      takeCommission,
    });
    const autoAmount = net.amount;

    if (force) state.companyReceivedManualOverride = false;
    if (autoAmount !== null && (force || !state.companyReceivedManualOverride)) {
      state.applyingAutoCompanyReceived = true;
      input.value = String(autoAmount);
      state.applyingAutoCompanyReceived = false;
    } else if (autoAmount === null && !state.companyReceivedManualOverride && String(input.value ?? '').trim() !== '') {
      // Cannot auto-compute (e.g. unpriced plan while taking commission): drop the stale
      // auto-filled amount. A value the user typed manually is kept.
      state.applyingAutoCompanyReceived = true;
      input.value = '';
      state.applyingAutoCompanyReceived = false;
    }

    const receivedRaw = String(input.value ?? '').trim();
    const received = receivedRaw === '' ? null : Number(receivedRaw);
    const priceRaw = String(values.price ?? '').trim();
    const price = priceRaw === '' ? null : Number(priceRaw);
    const bits = [];
    let helperClass = 'field-helper';

    if (state.companyReceivedManualOverride) {
      if (autoAmount !== null) {
        bits.push(`已手动修改公司实收（自动计算值 ${formatHelperMoney(autoAmount, currency)}）`);
      } else {
        bits.push('已手动修改公司实收');
      }
      helperClass = 'field-helper is-manual';
      if (recalcBtn) recalcBtn.classList.remove('hidden');
    } else if (net.reason === 'no-commission-selling') {
      bits.push(
        `${founder && !takeCommission ? '创始人免提成' : '不拿销售提成'}：按成交价 ${formatHelperMoney(autoAmount, currency)}`
      );
      if (recalcBtn) recalcBtn.classList.add('hidden');
    } else if (net.reason === 'no-commission-official') {
      bits.push(
        `${founder && !takeCommission ? '创始人免提成' : '不拿销售提成'}：尚未填写成交价，暂按官方定价 ${formatHelperMoney(autoAmount, currency)}`
      );
      if (recalcBtn) recalcBtn.classList.add('hidden');
    } else if (net.reason === 'discount-exceeds-commission') {
      bits.push(
        `低于定价且差额超提成：按成交价 ${formatHelperMoney(autoAmount, currency)}（官方定价 ${formatHelperMoney(deal.officialPrice, currency)} - 成交价 ${formatHelperMoney(price, currency)} = 差额 ${formatHelperMoney(Math.round((deal.officialPrice - price) * 100) / 100, currency)} > 提成 ${formatHelperMoney(deal.commission, currency)}，视为销售无提成）`
      );
      if (recalcBtn) recalcBtn.classList.add('hidden');
    } else if (net.reason === 'official-minus-commission') {
      bits.push(
        `官方定价 ${formatHelperMoney(deal.officialPrice, currency)} - 提成 ${formatHelperMoney(deal.commission, currency)} = ${formatHelperMoney(autoAmount, currency)}（超出官方价的溢价归销售，特殊抵扣可直接修改）`
      );
      if (recalcBtn) recalcBtn.classList.add('hidden');
    } else {
      bits.push(
        takeCommission
          ? '当前计划暂无定价表官方价，请手动填写公司实收首付（扣抽成后实际到账）。'
          : '不拿销售提成，但尚未填写成交价且当前计划暂无官方价，请手动填写公司实收首付。'
      );
      if (recalcBtn) recalcBtn.classList.add('hidden');
    }

    if (
      takeCommission &&
      deal &&
      price !== null &&
      Number.isFinite(price) &&
      price > deal.officialPrice + 0.009
    ) {
      const markup = Math.round((price - deal.officialPrice) * 100) / 100;
      const salesTake = Math.round((deal.commission + markup) * 100) / 100;
      bits.push(
        `销售实得：提成 ${formatHelperMoney(deal.commission, currency)} + 溢价 ${formatHelperMoney(markup, currency)} = ${formatHelperMoney(salesTake, currency)}`
      );
    }

    if (received !== null && Number.isFinite(received) && price !== null && Number.isFinite(price) && price > 0) {
      if (received > price + 0.009) {
        bits.push('公司实收高于客户成交价，请确认是否填错。');
        helperClass = 'field-helper is-warning';
      } else if (!state.companyReceivedManualOverride && Math.abs(received - price) < 0.009 && takeCommission && net.reason !== 'discount-exceeds-commission') {
        bits.push('无差额，全额到账');
      } else if (received < price - 0.009 && !deal) {
        const diff = Math.round((price - received) * 100) / 100;
        bits.push(`与成交价差额：${formatHelperMoney(diff, currency)}（销售抽成/优惠）`);
      }
    }

    if (helper) {
      helper.textContent = bits.join('\n');
      helper.className = helperClass;
    }
  }

  function syncPaymentScreenshotRequirement(prefix, paidValue) {
    const badge = $(`${prefix}-screenshot-badge`);
    if (!badge) return;
    const required = paidValue === '是';
    badge.textContent = required ? '必填' : '选填';
    badge.className = required ? 'req-badge' : 'opt-badge';
  }

  function clearScreenshotFieldError(prefix) {
    if (prefix === 'tx') {
      const span = document.querySelector('[data-tx-error-for="screenshotUrl"]');
      if (span) span.textContent = '';
      return;
    }
    const form = $('register-form');
    if (!form) return;
    const span = form.querySelector('[data-error-for="paymentScreenshot"]');
    if (span) span.textContent = '';
  }

  function syncDeliveryExtraVisibility(prefix, deliveredValue) {
    const extraBox = $(`${prefix}-delivery-extra`);
    if (!extraBox) return;
    const isDelivered = deliveredValue === '是';
    extraBox.classList.toggle('hidden', !isDelivered);

    if (isDelivered) {
      const form = prefix === 'reg' ? $('register-form') : $('edit-form');
      const checkedStatus = form.querySelector('input[name="accountStatus"]:checked');
      if (!checkedStatus) {
        const onRadio = form.querySelector('input[name="accountStatus"][value="ON"]');
        if (onRadio) onRadio.checked = true;
      }
    }
  }

  // --- Form Extraction & Client Validation ---
  function readFormValues(formEl) {
    const fd = new FormData(formEl);
    const delivered = String(fd.get('delivered') ?? '').trim();
    return {
      name: String(fd.get('name') ?? '').trim(),
      email: String(fd.get('email') ?? '').trim(),
      wechat: String(fd.get('wechat') ?? '').trim(),
      telegram: String(fd.get('telegram') ?? '').trim(),
      phone: String(fd.get('phone') ?? '').trim(),
      plan: String(fd.get('plan') ?? '').trim(),
      planDetail: String(fd.get('planDetail') ?? '').trim(),
      price: String(fd.get('price') ?? '').trim(),
      currency: String(fd.get('currency') ?? '').trim().toUpperCase(),
      paid: String(fd.get('paid') ?? '').trim(),
      delivered,
      deliveryEmail: delivered === '是' ? String(fd.get('deliveryEmail') ?? '').trim() : '',
      accountStatus:
        delivered === '是' ? String(fd.get('accountStatus') ?? '').trim().toUpperCase() : '',
      // Native <input type="date"> yields YYYY-MM-DD; sheets store DD/MM/YYYY. Blank -> '0' (pending).
      startDate: OS.inputValueToSheetDate(fd.get('startDate')),
      nextRenewalDate: OS.inputValueToSheetDate(fd.get('nextRenewalDate')),
      warrantyTier: String(fd.get('warrantyTier') ?? '').trim(),
      companyReceivedAmount: String(
        (formEl.querySelector('[name="companyReceivedAmount"]') || {}).value ??
          fd.get('companyReceivedAmount') ??
          ''
      ).trim(),
    };
  }

  function validateClientPayload(values, screenshotContext = {}) {
    const errors = {};
    if (!values.name) errors.name = '请填写 Name/称号';
    if (!values.email) {
      errors.email = '请填写 Email';
    } else if (!isValidEmail(values.email)) {
      errors.email = '请输入有效的 Email 地址（如 user@example.com）';
    }
    if (!ALLOWED_PLANS.includes(values.plan)) {
      errors.plan = '购买方案请五选一：Claude / Gemini / ChatGPT / Grok / TBD';
    } else {
      const allowedDetails = PLAN_OPTIONS_MAP[values.plan] || [];
      if (values.plan === 'TBD') {
        if (values.planDetail.length > 300) {
          errors.planDetail = 'TBD 备注最多 300 个字符';
        }
      } else if (!allowedDetails.includes(values.planDetail)) {
        errors.planDetail = `请选择 ${values.plan} 的具体计划（${allowedDetails.join(' / ')}）`;
      }
    }
    if (values.price === '') {
      errors.price = '请填写客户成交价（不确定先填 0）';
    } else {
      const num = Number(values.price);
      if (!Number.isFinite(num) || num < 0) {
        errors.price = '客户成交价需为大于或等于 0 的数字';
      }
    }
    if (screenshotContext.requireCompanyReceivedAmount && values.paid === '是') {
      if (values.companyReceivedAmount === '') {
        errors.companyReceivedAmount = '已支付时，请填写公司实收首付（扣抽成后实际到账，可为 0）';
      } else {
        const companyReceived = Number(values.companyReceivedAmount);
        if (!Number.isFinite(companyReceived) || companyReceived < 0) {
          errors.companyReceivedAmount = '公司实收首付需为大于或等于 0 的数字';
        }
      }
    }
    if (!values.currency) {
      errors.currency = '请填写币种（如 CNY / USD / SGD）';
    }
    if (!['是', '否'].includes(values.paid)) {
      errors.paid = '请选择是否支付';
    }
    if (!['是', '否'].includes(values.delivered)) {
      errors.delivered = '请选择是否交付';
    }
    if (values.delivered === '是') {
      if (!values.deliveryEmail) {
        errors.deliveryEmail = '已交付时，请填写交付号邮箱';
      } else if (!isValidEmail(values.deliveryEmail)) {
        errors.deliveryEmail = '请输入有效的邮箱格式（如 user@gmail.com）';
      }
      if (!ALLOWED_ACCOUNT_STATUS.includes(values.accountStatus)) {
        errors.accountStatus = '请选择账号状态（ON / OFF）';
      }
    }
    if (!values.startDate) {
      errors.startDate = '请选择方案开始时间';
    } else if (!isValidStartDate(values.startDate)) {
      errors.startDate = '请选择有效的方案开始时间';
    }
    if (!values.nextRenewalDate) {
      errors.nextRenewalDate = '请选择下次续费时间';
    } else if (!isValidStartDate(values.nextRenewalDate)) {
      errors.nextRenewalDate = '请选择有效的下次续费时间';
    }
    if (!['Yes', 'No'].includes(values.warrantyTier)) {
      errors.warrantyTier = '请选择 Warranty Tier（包退款 / 不退款）';
    }
    const pendingScreenshot = screenshotContext.pending;
    const existingScreenshot = String(screenshotContext.existingUrl || '').trim();
    const requireScreenshot = screenshotContext.requireScreenshot !== false;
    if (requireScreenshot && values.paid === '是' && !pendingScreenshot && !existingScreenshot) {
      errors.paymentScreenshot = '已支付订单必须上传收款截图';
    }
    return errors;
  }

  function attachPendingScreenshot(values, prefix) {
    const pending = state.pendingScreenshots[prefix];
    if (!pending) return values;
    return {
      ...values,
      paymentScreenshotData: pending.dataBase64,
      paymentScreenshotMime: pending.mimeType,
      paymentScreenshotFileName: pending.fileName,
    };
  }

  function renderFormErrors(formEl, errorAttr, errors) {
    let firstInvalidInput = null;
    formEl.querySelectorAll(`[${errorAttr}]`).forEach((span) => {
      const field = span.getAttribute(errorAttr);
      span.textContent = errors[field] || '';
    });
    formEl.querySelectorAll('input, textarea, select').forEach((input) => {
      if (input.name && errors[input.name]) {
        input.classList.add('input-invalid');
        if (!firstInvalidInput && input.type !== 'radio' && input.type !== 'hidden') {
          firstInvalidInput = input;
        }
      } else {
        input.classList.remove('input-invalid');
      }
    });
    if (firstInvalidInput) {
      firstInvalidInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (errors.paymentScreenshot) {
      const shot = formEl.querySelector('.screenshot-uploader');
      if (shot) shot.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  // --- Live Preview (Desktop) ---
  function updatePreviewSlip() {
    const form = $('register-form');
    if (!form) return;
    const v = readFormValues(form);
    $('preview-name').textContent = v.name || '未填写';
    const planLabel =
      v.plan === 'TBD'
        ? 'TBD'
        : v.planDetail
          ? `${v.plan} · ${v.planDetail}`
          : v.plan || 'Claude';
    $('preview-plan').textContent = planLabel;

    const emailTxt = v.email ? `Email：${v.email}` : 'Email：待填';
    const wechatTxt = v.wechat ? `微信：${v.wechat}` : '微信：—';
    const tgTxt = v.telegram ? `TG：${v.telegram}` : 'TG：—';
    const phoneTxt = v.phone ? `电话：${v.phone}` : '电话：—';
    $('preview-contact').textContent = `${emailTxt} · ${wechatTxt} · ${tgTxt} · ${phoneTxt}`;

    const cur = v.currency || 'CNY';
    const priceText = v.price === '' ? '未填写' : v.price === '0' ? '0（待定）' : formatPrice(v.price);
    $('preview-price').textContent = `${cur} ${priceText}`;
    const companyReceivedRow = $('preview-company-received-row');
    if (companyReceivedRow) {
      if (v.paid === '是' && v.companyReceivedAmount !== '') {
        companyReceivedRow.classList.remove('hidden');
        $('preview-company-received').textContent = `${cur} ${formatPrice(v.companyReceivedAmount)}`;
      } else {
        companyReceivedRow.classList.add('hidden');
      }
    }

    const paidEl = $('preview-paid');
    paidEl.textContent = v.paid === '是' ? '已支付' : '未支付';
    paidEl.className = `wax-stamp ${v.paid === '是' ? 'stamp-paid' : 'stamp-unpaid'}`;

    const delivEl = $('preview-delivered');
    delivEl.textContent = v.delivered === '是' ? '已交付' : '未交付';
    delivEl.className = `wax-stamp ${v.delivered === '是' ? 'stamp-delivered' : 'stamp-pending'}`;

    const warrantyEl = $('preview-warranty');
    if (warrantyEl) {
      warrantyEl.textContent = warrantyTierLabel(v.warrantyTier);
      warrantyEl.className = `wax-stamp ${v.warrantyTier === 'Yes' ? 'stamp-paid' : 'stamp-pending'}`;
    }

    const statusEl = $('preview-status');
    const emailRow = $('preview-email-row');
    if (v.delivered === '是') {
      statusEl.classList.remove('hidden');
      statusEl.textContent = `状态：${v.accountStatus || 'ON'}`;
      statusEl.className = `wax-stamp ${v.accountStatus === 'OFF' ? 'stamp-pending' : 'stamp-paid'}`;
      emailRow.classList.remove('hidden');
      $('preview-email').textContent = v.deliveryEmail || '待填写';
    } else {
      statusEl.classList.add('hidden');
      emailRow.classList.add('hidden');
    }

    $('preview-date').textContent = v.startDate === '0' ? '0（待定）' : v.startDate || '未填写';
    $('preview-renewal').textContent =
      v.nextRenewalDate === '0' ? '0（待定）' : v.nextRenewalDate || '未填写';

    let comment = '核对无误后点击「提交登记」即可保存。';
    if (v.plan === 'TBD' && v.planDetail) {
      comment = `TBD 备注：${v.planDetail}`;
    } else if (v.delivered === '是' && v.accountStatus === 'OFF') {
      comment = '已交付账号当前为 OFF 状态。';
    } else if (v.paid === '是' && v.delivered === '否') {
      comment = '已支付但未交付，记得后续跟进交付。';
    } else if (v.paid === '是' && v.delivered === '是') {
      comment = '已支付并完成交付，记录清晰完整。';
    }
    $('preview-comment').textContent = comment;
    syncRefundOffsetUi();
  }

  // --- CRUD Operations ---
  async function loadRecords({ notify = false, silent = false } = {}) {
    if (state.isLoadingRecords) return;
    state.isLoadingRecords = true;
    try {
      const data = await apiRequest('/api/records', { method: 'GET' });
      state.records = Array.isArray(data.records) ? data.records : [];
      await loadTransactions({ silent: true });
      syncRefundOffsetUi();
      if (data.storage) {
        state.storage = data.storage;
        renderStorageStatus(data.storage);
      }
      updateSyncTimestamp();
      renderKpisAndBadge();
      renderRecordsTable();
      if (notify) {
        showToast('数据已刷新', 'info');
      }
    } catch (err) {
      if (!silent) {
        showToast(err.message || '加载失败', 'error');
      }
    } finally {
      state.isLoadingRecords = false;
    }
  }

  function resetRegisterForm(keepCurrency = 'CNY') {
    const form = $('register-form');
    form.reset();
    $('reg-currency').value = keepCurrency || 'CNY';
    renderPlanDetailControl('reg', 'Claude', 'Pro');
    syncDeliveryExtraVisibility('reg', '否');
    syncPaymentScreenshotRequirement('reg', '否');
    applyDefaultTakeCommission();
    state.companyReceivedManualOverride = false;
    state.refundOffsetCashManual = false;
    syncCompanyReceivedField();
    if ($('reg-refund-offset-enabled')) $('reg-refund-offset-enabled').checked = false;
    if ($('reg-refund-offset-cash')) $('reg-refund-offset-cash').value = '0';
    if ($('reg-refund-offset-source')) $('reg-refund-offset-source').value = '';
    if ($('reg-refund-offset-amount')) $('reg-refund-offset-amount').value = '';
    clearPendingScreenshot('reg');
    renderFormErrors(form, 'data-error-for', {});
    updatePreviewSlip();
    syncRefundOffsetUi();
  }

  async function handleRegisterSubmit(e) {
    e.preventDefault();
    const form = $('register-form');
    const values = readFormValues(form);
    const clientErrors = validateClientPayload(values, {
      pending: state.pendingScreenshots.reg,
      existingUrl: '',
      requireCompanyReceivedAmount: true,
    });
    const offsetCheck = validateRefundOffsetDraft(values);
    Object.assign(clientErrors, offsetCheck.errors);
    renderFormErrors(form, 'data-error-for', clientErrors);
    if (Object.keys(clientErrors).length > 0) {
      showToast(Object.values(clientErrors)[0], 'error');
      return;
    }

    const btn = $('submit-register-btn');
    btn.disabled = true;
    try {
      const data = await apiRequest('/api/records', {
        method: 'POST',
        body: JSON.stringify({
          ...attachPendingScreenshot(values, 'reg'),
          price: Number(values.price),
          ...(values.paid === '是'
            ? { companyReceivedAmount: Number(values.companyReceivedAmount) }
            : {}),
          ...(offsetCheck.payload ? { refundOffset: offsetCheck.payload } : {}),
        }),
      });
      state.records.push(data.record);
      await loadTransactions({ silent: true });
      updateSyncTimestamp();
      renderKpisAndBadge();
      renderRecordsTable();
      resetRegisterForm(values.currency || 'CNY');
      showToast(data.message || '登记成功', 'success');
    } catch (err) {
      if (err.errors) {
        renderFormErrors(form, 'data-error-for', err.errors);
      }
      showToast(err.message || '登记失败', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  const SHUTDOWN_NO_REFUND_REASONS = ['到期未续费', '无质保', '超 10 天质保期', '已抵扣至新单', '其他'];

  function todayIsoDateClient() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Hong_Kong',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    return `${year}-${month}-${day}`;
  }

  function orderHasRefundTransaction(orderId) {
    const summary = txSummaryFor(orderId);
    if (summary && (summary.hasRefundTransaction || summary.hasRefund)) return true;
    return (state.transactions || []).some(
      (tx) => tx && String(tx.orderId || '') === String(orderId || '') && tx.type === 'Refund'
    );
  }

  function currentEditAccountStatus() {
    const checked = document.querySelector('#edit-form input[name="accountStatus"]:checked');
    return checked ? String(checked.value || '').trim().toUpperCase() : '';
  }

  function currentShutdownMode() {
    const checked = document.querySelector('#edit-form input[name="shutdownRefundMode"]:checked');
    return checked ? String(checked.value || '').trim() : '';
  }

  function currentShutdownReason() {
    const checked = document.querySelector('#edit-form input[name="shutdownRefundReason"]:checked');
    return checked ? String(checked.value || '').trim() : '';
  }

  function shutdownTriggerActive() {
    const delivered = document.querySelector('#edit-form input[name="delivered"]:checked');
    return (
      state.originalAccountStatus === 'ON' &&
      state.originalPaid === '是' &&
      delivered &&
      delivered.value === '是' &&
      currentEditAccountStatus() === 'OFF'
    );
  }

  function pendingShutdownScreenshots(kind) {
    const key = kind === 'no_refund' ? 'shutdownNorefund' : 'shutdown';
    return Array.isArray(state.pendingScreenshots[key]) ? state.pendingScreenshots[key] : [];
  }

  function renderShutdownPendingPreviews(kind) {
    const isNoRefund = kind === 'no_refund';
    const box = $(isNoRefund ? 'edit-shutdown-norefund-screenshot-preview-box' : 'edit-shutdown-screenshot-preview-box');
    const clearBtn = $(isNoRefund ? 'edit-shutdown-norefund-clear-screenshots' : 'edit-shutdown-clear-screenshots');
    const pending = pendingShutdownScreenshots(kind);
    if (!box) return;
    if (!pending.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      if (clearBtn) clearBtn.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    if (clearBtn) clearBtn.classList.remove('hidden');
    const attr = isNoRefund ? 'data-remove-shutdown-norefund-shot' : 'data-remove-shutdown-shot';
    box.innerHTML = pending
      .map(
        (shot, idx) => `
          <div class="tx-shot-preview">
            <img src="${escapeHtml(shot.previewUrl)}" alt="截图 ${idx + 1} 预览" />
            <button type="button" ${attr}="${idx}">移除</button>
          </div>`
      )
      .join('');
  }

  function clearPendingShutdownScreenshots(kind) {
    const key = kind === 'no_refund' ? 'shutdownNorefund' : 'shutdown';
    pendingShutdownScreenshots(kind).forEach((shot) => {
      if (shot && shot.previewUrl) URL.revokeObjectURL(shot.previewUrl);
    });
    state.pendingScreenshots[key] = [];
    const input = $(kind === 'no_refund' ? 'edit-shutdown-norefund-screenshot' : 'edit-shutdown-screenshot');
    if (input) input.value = '';
    renderShutdownPendingPreviews(kind);
  }

  async function addPendingShutdownScreenshots(kind, fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const key = kind === 'no_refund' ? 'shutdownNorefund' : 'shutdown';
    const pending = pendingShutdownScreenshots(kind);
    if (pending.length + files.length > 8) {
      showToast('每笔流水最多 8 张截图', 'error');
      return;
    }
    try {
      for (const file of files) {
        pending.push(await compressScreenshotFile(file));
      }
      state.pendingScreenshots[key] = pending;
      renderShutdownPendingPreviews(kind);
    } catch (err) {
      showToast(err.message || '截图处理失败', 'error');
    }
  }

  function clearShutdownRefundErrors() {
    const form = $('edit-form');
    if (!form) return;
    [
      'shutdownRefund',
      'amount',
      'transactionDate',
      'notes',
      'reason',
      'noRefundNotes',
      'screenshotUrl',
    ].forEach((field) => {
      const span = form.querySelector(`[data-edit-error-for="${field}"]`);
      if (span) span.textContent = '';
    });
    [
      'edit-shutdown-amount',
      'edit-shutdown-date',
      'edit-shutdown-notes',
      'edit-shutdown-norefund-notes',
    ].forEach((id) => {
      const input = $(id);
      if (input) input.classList.remove('input-invalid');
    });
  }

  function resetShutdownRefundUi() {
    document.querySelectorAll('#edit-form input[name="shutdownRefundMode"]').forEach((input) => {
      input.checked = false;
    });
    document.querySelectorAll('#edit-form input[name="shutdownRefundReason"]').forEach((input) => {
      input.checked = false;
    });
    if ($('edit-shutdown-amount')) $('edit-shutdown-amount').value = '';
    if ($('edit-shutdown-date')) $('edit-shutdown-date').value = todayIsoDateClient();
    if ($('edit-shutdown-notes')) $('edit-shutdown-notes').value = '';
    if ($('edit-shutdown-norefund-notes')) $('edit-shutdown-norefund-notes').value = '';
    clearPendingShutdownScreenshots('refund');
    clearPendingShutdownScreenshots('no_refund');
    const info = $('edit-shutdown-refund-info');
    const box = $('edit-shutdown-refund-box');
    if (info) info.classList.add('hidden');
    if (box) box.classList.add('hidden');
    if ($('edit-shutdown-refund-fields')) $('edit-shutdown-refund-fields').classList.add('hidden');
    if ($('edit-shutdown-norefund-fields')) $('edit-shutdown-norefund-fields').classList.add('hidden');
    clearShutdownRefundErrors();
  }

  function syncShutdownRefundUi() {
    const info = $('edit-shutdown-refund-info');
    const box = $('edit-shutdown-refund-box');
    const refundFields = $('edit-shutdown-refund-fields');
    const noRefundFields = $('edit-shutdown-norefund-fields');
    const orderId = $('edit-id') ? $('edit-id').value : '';
    const record = state.records.find((r) => r.id === orderId);
    const trigger = shutdownTriggerActive();
    const hasRefund = orderId ? orderHasRefundTransaction(orderId) : false;

    if (!trigger) {
      if (info) info.classList.add('hidden');
      if (box) box.classList.add('hidden');
      if (refundFields) refundFields.classList.add('hidden');
      if (noRefundFields) noRefundFields.classList.add('hidden');
      clearShutdownRefundErrors();
      return;
    }

    if (hasRefund) {
      if (info) info.classList.remove('hidden');
      if (box) box.classList.add('hidden');
      return;
    }

    if (info) info.classList.add('hidden');
    if (box) box.classList.remove('hidden');
    const mode = currentShutdownMode();
    if (refundFields) refundFields.classList.toggle('hidden', mode !== 'refund');
    if (noRefundFields) noRefundFields.classList.toggle('hidden', mode !== 'no_refund');
    if ($('edit-shutdown-date') && !$('edit-shutdown-date').value) {
      $('edit-shutdown-date').value = todayIsoDateClient();
    }
    if ($('edit-shutdown-net-hint') && record) {
      $('edit-shutdown-net-hint').textContent = `当前可退余额：¥${formatPrice(remainingRefundableNet(record))}`;
    }
    const reason = currentShutdownReason();
    if ($('edit-shutdown-norefund-notes-badge')) {
      $('edit-shutdown-norefund-notes-badge').textContent = reason === '其他' ? '必填' : '选填';
      $('edit-shutdown-norefund-notes-badge').className = reason === '其他' ? 'req-badge' : 'opt-badge';
    }
  }

  function validateShutdownRefundDraft(values) {
    const errors = {};
    if (!shutdownTriggerActive()) {
      return { errors, payload: null };
    }
    const orderId = $('edit-id') ? $('edit-id').value : '';
    if (orderHasRefundTransaction(orderId)) {
      return { errors, payload: null };
    }
    const mode = currentShutdownMode();
    if (mode !== 'refund' && mode !== 'no_refund') {
      errors.shutdownRefund = '请选择「有退款」或「无需退款（¥0）」';
      return { errors, payload: null };
    }

    const record = state.records.find((r) => r.id === orderId);
    if (mode === 'refund') {
      const amountRaw = String(($('edit-shutdown-amount') || {}).value ?? '').trim();
      const amount = Number(amountRaw);
      const date = String(($('edit-shutdown-date') || {}).value ?? '').trim();
      const notes = String(($('edit-shutdown-notes') || {}).value ?? '').trim();
      const shots = pendingShutdownScreenshots('refund');
      if (!amountRaw || !Number.isFinite(amount) || amount <= 0) {
        errors.amount = '退款金额需大于 0';
      } else if (record) {
        const remaining = remainingRefundableNet(record);
        if (amount > remaining) {
          errors.amount = `退款金额不能超过当前可退余额（¥${remaining}）`;
        }
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        errors.transactionDate = '退款日期需为 YYYY-MM-DD';
      }
      if (!notes && !shots.length) {
        errors.notes = '有退款时请填写备注或上传退款截图';
      }
      if (Object.keys(errors).length) return { errors, payload: null };
      return {
        errors,
        payload: {
          mode: 'refund',
          amount,
          transactionDate: date,
          notes,
          screenshots: shots.map((shot) => ({
            data: shot.dataBase64,
            mime: shot.mimeType,
            fileName: shot.fileName,
            screenshotData: shot.dataBase64,
            screenshotMime: shot.mimeType,
          })),
        },
      };
    }

    const reason = currentShutdownReason();
    const notes = String(($('edit-shutdown-norefund-notes') || {}).value ?? '').trim();
    const shots = pendingShutdownScreenshots('no_refund');
    if (!SHUTDOWN_NO_REFUND_REASONS.includes(reason)) {
      errors.reason = '请选择无需退款原因';
    } else if (reason === '其他' && !notes) {
      errors.noRefundNotes = '选择「其他」时请填写补充说明';
    }
    if (Object.keys(errors).length) return { errors, payload: null };
    return {
      errors,
      payload: {
        mode: 'no_refund',
        reason,
        notes,
        transactionDate: todayIsoDateClient(),
        screenshots: shots.map((shot) => ({
          data: shot.dataBase64,
          mime: shot.mimeType,
          fileName: shot.fileName,
          screenshotData: shot.dataBase64,
          screenshotMime: shot.mimeType,
        })),
      },
    };
  }

  function populateEditForm(record) {
    const form = $('edit-form');
    renderFormErrors(form, 'data-edit-error-for', {});
    $('edit-conflict-banner').classList.add('hidden');
    state.conflictLatestRecord = null;
    state.editingUpdatedAt = record.updatedAt || null;

    $('edit-id').value = record.id;
    $('edit-name').value = record.name || '';
    $('edit-email').value = record.email || '';
    $('edit-wechat').value = record.wechat || '';
    $('edit-telegram').value = record.telegram || '';
    $('edit-phone').value = record.phone || '';
    $('edit-price').value = String(record.price ?? 0);
    $('edit-currency').value = record.currency || 'CNY';
    $('edit-deliveryEmail').value = record.deliveryEmail || '';
    $('edit-startDate').value = OS.sheetDateToInputValue(record.startDate);
    $('edit-nextRenewalDate').value = OS.sheetDateToInputValue(record.nextRenewalDate);

    const selectedPlan = ALLOWED_PLANS.includes(record.plan) ? record.plan : 'TBD';
    form.querySelectorAll('input[name="plan"]').forEach((r) => {
      r.checked = r.value === selectedPlan;
    });
    const fallbackComment =
      !ALLOWED_PLANS.includes(record.plan) && record.plan
        ? [record.plan, record.planDetail].filter(Boolean).join(' - ')
        : record.planDetail || '';
    renderPlanDetailControl('edit', selectedPlan, fallbackComment);

    form.querySelectorAll('input[name="paid"]').forEach((r) => {
      r.checked = r.value === record.paid;
    });
    form.querySelectorAll('input[name="delivered"]').forEach((r) => {
      r.checked = r.value === record.delivered;
    });

    const acctVal = ALLOWED_ACCOUNT_STATUS.includes(record.accountStatus)
      ? record.accountStatus
      : 'ON';
    form.querySelectorAll('input[name="accountStatus"]').forEach((r) => {
      r.checked = r.value === acctVal;
    });

    const warrantyVal = record.warrantyTier === 'Yes' || record.warrantyTier === 'No' ? record.warrantyTier : '';
    form.querySelectorAll('input[name="warrantyTier"]').forEach((r) => {
      r.checked = warrantyVal ? r.value === warrantyVal : false;
    });

    state.existingEditScreenshot = record.paymentScreenshot || '';
    renderEditPaymentShot(record);
    syncDeliveryExtraVisibility('edit', record.delivered);
    renderEditTransactionSummary(record.id);
    state.originalAccountStatus = ALLOWED_ACCOUNT_STATUS.includes(record.accountStatus)
      ? record.accountStatus
      : '';
    state.originalPaid = record.paid || '';
    resetShutdownRefundUi();
    syncShutdownRefundUi();
  }

  function renderEditPaymentShot(record) {
    const viewBtn = $('edit-view-screenshot-btn');
    const hint = $('edit-payment-shot-hint');
    const url = String((record && record.paymentScreenshot) || '').trim();
    if (viewBtn) {
      viewBtn.classList.toggle('hidden', !url);
      if (url) viewBtn.dataset.viewScreenshot = url;
      else delete viewBtn.dataset.viewScreenshot;
    }
    if (hint) {
      hint.textContent = url
        ? '订单上已保存首付截图。后续收款、退款与补传截图请到收支流水中管理。'
        : '收款、退款与截图请到收支流水中管理，避免重复上传或重复记账。';
    }
  }

  function openEditModal(recordId) {
    const record = state.records.find((r) => r.id === recordId);
    if (!record) return;
    populateEditForm(record);
    $('edit-modal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  async function handleEditSubmit(e) {
    e.preventDefault();
    const form = $('edit-form');
    const id = $('edit-id').value;
    const values = readFormValues(form);
    const clientErrors = validateClientPayload(values, {
      requireScreenshot: false,
    });
    const shutdownCheck = validateShutdownRefundDraft(values);
    const mergedErrors = { ...clientErrors, ...shutdownCheck.errors };
    renderFormErrors(form, 'data-edit-error-for', mergedErrors);
    if (Object.keys(mergedErrors).length > 0) {
      showToast(Object.values(mergedErrors)[0], 'error');
      return;
    }

    const btn = $('save-edit-btn');
    btn.disabled = true;
    try {
      const data = await apiRequest(`/api/records/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...values,
          price: Number(values.price),
          expectedUpdatedAt: state.editingUpdatedAt,
          ...(shutdownCheck.payload ? { shutdownRefund: shutdownCheck.payload } : {}),
        }),
      });
      const idx = state.records.findIndex((r) => r.id === id);
      if (idx !== -1) state.records[idx] = data.record;
      await loadTransactions({ silent: true });
      updateSyncTimestamp();
      renderKpisAndBadge();
      renderRecordsTable();
      closeModal('edit-modal');
      showToast(data.message || '修改已保存', 'success');
    } catch (err) {
      if (err.status === 409 && err.code === 'CONFLICT' && err.currentRecord) {
        const latest = err.currentRecord;
        state.conflictLatestRecord = latest;
        const idx = state.records.findIndex((r) => r.id === latest.id);
        if (idx !== -1) state.records[idx] = latest;
        renderKpisAndBadge();
        renderRecordsTable();
        $('edit-conflict-text').textContent = err.message;
        $('edit-conflict-banner').classList.remove('hidden');
        $('edit-conflict-banner').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        showToast('检测到修改冲突，请先加载最新数据', 'error');
        return;
      }
      if (err.errors) {
        renderFormErrors(form, 'data-edit-error-for', err.errors);
      }
      showToast(err.message || '保存失败', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function openDeleteModal(recordId) {
    const record = state.records.find((r) => r.id === recordId);
    if (!record) return;
    state.deletingId = recordId;
    $('delete-target-name').textContent = `「${record.name}」`;
    $('delete-modal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  async function confirmDelete() {
    if (!state.deletingId) return;
    const btn = $('confirm-delete-btn');
    btn.disabled = true;
    try {
      const data = await apiRequest(`/api/records/${encodeURIComponent(state.deletingId)}`, {
        method: 'DELETE',
      });
      state.records = state.records.filter((r) => r.id !== state.deletingId);
      state.deletingId = null;
      updateSyncTimestamp();
      renderKpisAndBadge();
      renderRecordsTable();
      closeModal('delete-modal');
      showToast(data.message || '已删除', 'info');
    } catch (err) {
      showToast(err.message || '删除失败', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function closeModal(modalId) {
    const el = $(modalId);
    if (!el) return;
    if (modalId === 'transactions-modal') {
      exitTxEditMode({ restoreForm: false });
    }
    el.classList.add('hidden');
    const anyOpen = ['edit-modal', 'delete-modal', 'sheets-modal', 'admins-modal', 'screenshot-modal', 'pricing-modal', 'transactions-modal'].some(
      (id) => $(id) && !$(id).classList.contains('hidden')
    );
    if (!anyOpen) {
      document.body.style.overflow = '';
    }
  }

  // --- KPIs, Upcoming Renewal Filter & Table/Cards Rendering ---
  function syncRenewalFilterUI() {
    const active = state.filters.upcomingRenewal;
    const chip = $('filter-upcoming-renewal-btn');
    const kpiCard = $('kpi-renewal-card');
    if (chip) {
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    }
    if (kpiCard) {
      kpiCard.classList.toggle('kpi-active', active);
    }
    const unpaidCard = $('kpi-unpaid-card');
    if (unpaidCard) unpaidCard.classList.toggle('kpi-active', state.filters.paid === '否');
  }

  // --- Effective payment status (overdue renewal => 未支付) & active ON delta ---
  const ON_SNAPSHOT_KEY = 'goodsir_on_snapshots_v1';

  function todayYmd() {
    return OS.todayYmdHK();
  }

  function getEffectivePaid(record) {
    return OS.getEffectivePaidStatus(record, todayYmd());
  }

  function renderPaidBadgeHtml(record, withPrefix) {
    const prefix = withPrefix ? '支付：' : '';
    if (OS.isOrderOverdueUnpaid(record, todayYmd())) {
      return `<span class="yn-badge yn-overdue" title="已过下次续费时间且账号仍为 ON，自动视为未支付">${prefix}逾期未续费</span>`;
    }
    const paid = getEffectivePaid(record) === '是';
    if (withPrefix) {
      return `<span class="yn-badge ${paid ? 'yn-yes' : 'yn-no'}">支付：${paid ? '是' : '未支付'}</span>`;
    }
    return `<span class="yn-badge ${paid ? 'yn-yes' : 'yn-no'}">${paid ? '是' : '未支付'}</span>`;
  }

  function readOnSnapshots() {
    try {
      const raw = localStorage.getItem(ON_SNAPSHOT_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveTodayOnSnapshot(today, onCount) {
    try {
      const snaps = readOnSnapshots();
      if (snaps[today] === onCount) return snaps;
      snaps[today] = onCount;
      // Keep only the last ~14 days.
      const cutoff = OS.shiftYmd(today, -14);
      Object.keys(snaps).forEach((k) => {
        if (k < cutoff) delete snaps[k];
      });
      localStorage.setItem(ON_SNAPSHOT_KEY, JSON.stringify(snaps));
      return snaps;
    } catch {
      return readOnSnapshots();
    }
  }

  function renderKpisAndBadge() {
    const total = state.records.length;
    const today = todayYmd();
    const paidCount = state.records.filter((r) => getEffectivePaid(r) === '是').length;
    const unpaidCount = total - paidCount;
    const overdueCount = state.records.filter((r) => OS.isOrderOverdueUnpaid(r, today)).length;
    const deliveredCount = state.records.filter((r) => r.delivered === '是').length;
    const undeliveredCount = total - deliveredCount;
    const paidUndelivered = state.records.filter((r) => r.paid === '是' && r.delivered === '否').length;
    const upcomingCount = state.records.filter(isUpcomingRenewal).length;

    const claudeCount = state.records.filter((r) => r.plan === 'Claude').length;
    const geminiCount = state.records.filter((r) => r.plan === 'Gemini').length;
    const chatgptCount = state.records.filter((r) => r.plan === 'ChatGPT').length;
    const grokCount = state.records.filter((r) => r.plan === 'Grok').length;
    const tbdCount = state.records.filter((r) => r.plan === 'TBD').length;

    $('records-count-badge').textContent = String(total);
    $('mobile-records-count-badge').textContent = String(total);
    $('kpi-total').textContent = String(total);
    $('kpi-tbd-sub').textContent =
      `Claude ${claudeCount} · Gemini ${geminiCount} · GPT ${chatgptCount} · Grok ${grokCount}${tbdCount ? ` · TBD ${tbdCount}` : ''} · 已交付 ${deliveredCount} / 未交付 ${undeliveredCount}`;
    $('kpi-unpaid').textContent = String(unpaidCount);
    $('kpi-unpaid-sub').textContent =
      overdueCount > 0 ? `逾期未续费 ${overdueCount} · 已支付 ${paidCount}` : `已支付 ${paidCount}`;
    const unpaidCard = $('kpi-unpaid-card');
    if (unpaidCard) unpaidCard.classList.toggle('kpi-active', state.filters.paid === '否');

    const snapshots = readOnSnapshots();
    const onDelta = OS.computeActiveOnDelta(state.records, today, snapshots);
    saveTodayOnSnapshot(today, onDelta.currentOn);
    $('kpi-active-on').textContent = String(onDelta.currentOn);
    const deltaEl = $('kpi-active-delta');
    deltaEl.textContent = onDelta.label;
    deltaEl.classList.toggle('kpi-delta-up', onDelta.delta > 0);
    deltaEl.classList.toggle('kpi-delta-down', onDelta.delta < 0);
    deltaEl.title =
      onDelta.source === 'snapshot'
        ? `昨日结束时 ON ${onDelta.yesterdayOn}（本机记录）`
        : `昨日 ON 约 ${onDelta.yesterdayOn}（按创建/更新时间估算）`;
    $('kpi-renewal-count').textContent = String(upcomingCount);
    $('filter-renewal-badge').textContent = String(upcomingCount);
    $('kpi-renewal-sub').textContent =
      upcomingCount > 0 ? '点击筛选 5 天内续费' : '未来 5 天暂无续费';

    let summary = '支持按任意字段排序、筛选即将续费账号，并随时修改或删除。';
    if (total === 0) {
      summary = '目前还没有用户记录，可以先登记第一位客户。';
    } else if (upcomingCount > 0) {
      summary = `🎩 好先生提醒：有 ${upcomingCount} 个账号将在 5 天内续费${paidUndelivered > 0 ? `，另有 ${paidUndelivered} 位已支付待交付` : ''}。`;
    } else if (paidUndelivered > 0) {
      summary = `当前有 ${paidUndelivered} 位已支付但未交付，${unpaidCount} 位未支付。`;
    } else if (unpaidCount > 0) {
      summary = `当前有 ${unpaidCount} 位未支付，未来 5 天暂无续费提醒。`;
    } else {
      summary = '所有客户状态清晰，未来 5 天暂无续费任务。';
    }
    $('ledger-humor-comment').textContent = summary;
  }

  function getFilteredAndSortedRecords() {
    const q = state.filters.search.trim().toLowerCase();
    let list = state.records.filter((r) => {
      if (state.filters.upcomingRenewal && !isUpcomingRenewal(r)) return false;
      if (state.filters.plan !== 'ALL' && r.plan !== state.filters.plan) return false;
      if (state.filters.paid !== 'ALL' && getEffectivePaid(r) !== state.filters.paid) return false;
      if (state.filters.delivered !== 'ALL' && r.delivered !== state.filters.delivered) return false;
      if (q) {
        const hay = [
          r.name,
          r.email,
          r.wechat,
          r.telegram,
          r.phone,
          r.plan,
          r.planDetail,
          r.currency,
          String(r.price),
          r.deliveryEmail,
          r.accountStatus,
          r.startDate,
          r.nextRenewalDate,
          r.warrantyTier,
          warrantyTierLabel(r.warrantyTier),
          r.paymentScreenshot,
          r.updatedBy,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (state.sortField) {
      const field = state.sortField;
      const mult = state.sortDir === 'asc' ? 1 : -1;
      list = [...list].sort((a, b) => compareByField(a, b, field) * mult);
    } else if (state.filters.upcomingRenewal) {
      // When viewing 即将续费 without explicit sort, default to soonest renewal first
      list = [...list].sort((a, b) => compareByField(a, b, 'nextRenewalDate'));
    }
    return list;
  }

  function compareByField(a, b, field) {
    if (field === 'price') {
      return (Number(a.price) || 0) - (Number(b.price) || 0);
    }
    if (field === 'plan') {
      return (PLAN_RANK[a.plan] ?? -1) - (PLAN_RANK[b.plan] ?? -1);
    }
    if (field === 'startDate' || field === 'nextRenewalDate') {
      const ta = parseDateForSort(a[field]);
      const tb = parseDateForSort(b[field]);
      if (ta === null && tb === null) return 0;
      if (ta === null) return 1;
      if (tb === null) return -1;
      return ta - tb;
    }
    if (field === 'paid' || field === 'delivered') {
      const va = a[field] === '是' ? 1 : 0;
      const vb = b[field] === '是' ? 1 : 0;
      return va - vb;
    }
    if (field === 'warrantyTier') {
      const rank = { Yes: 2, No: 1, '': 0 };
      return (rank[a.warrantyTier || ''] ?? 0) - (rank[b.warrantyTier || ''] ?? 0);
    }
    if (field === 'accountStatus') {
      const rank = { ON: 2, OFF: 1, '': 0 };
      return (rank[a.accountStatus || ''] ?? 0) - (rank[b.accountStatus || ''] ?? 0);
    }
    const sa = String(a[field] ?? '');
    const sb = String(b[field] ?? '');
    if (!sa && sb) return 1;
    if (sa && !sb) return -1;
    return sa.localeCompare(sb, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  }

  function updateSortControlsUI() {
    document.querySelectorAll('.sort-btn').forEach((btn) => {
      const field = btn.dataset.sortField;
      const arrow = btn.querySelector('.sort-arrow');
      if (field === state.sortField) {
        btn.classList.add('sort-active');
        arrow.textContent = state.sortDir === 'asc' ? '▲' : '▼';
      } else {
        btn.classList.remove('sort-active');
        arrow.textContent = '⇅';
      }
    });

    const mobileSelect = $('mobile-sort-select');
    const mobileDirBtn = $('mobile-sort-dir-btn');
    if (mobileSelect && mobileDirBtn) {
      mobileSelect.value = state.sortField || '';
      mobileDirBtn.disabled = !state.sortField;
      mobileDirBtn.textContent = state.sortDir === 'asc' ? '升序 ▲' : '降序 ▼';
    }

    const indicator = $('table-sort-indicator');
    if (!state.sortField) {
      indicator.textContent = state.filters.upcomingRenewal ? '排序：最近续费优先' : '排序：默认';
    } else {
      const dirLabel = state.sortDir === 'asc' ? '升序 ▲' : '降序 ▼';
      indicator.textContent = `排序：${FIELD_LABELS[state.sortField]}（${dirLabel}）`;
    }
  }

  function txSummaryFor(orderId) {
    return state.txSummaries[orderId] || null;
  }

  function formatTxMoney(amount, currency) {
    return `${currency || 'CNY'} ${formatPrice(amount)}`;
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

  function remainingRefundableNet(record) {
    if (!record || !record.id) return 0;
    const summary = txSummaryFor(record.id);
    if (summary && Number.isFinite(Number(summary.netReceived))) {
      return Math.round(Number(summary.netReceived) * 100) / 100;
    }
    if (record.paid !== '是') return 0;
    return Math.round((Number(record.price) || 0) * 100) / 100;
  }

  function refundOffsetEnabled() {
    const box = $('reg-refund-offset-enabled');
    return Boolean(box && box.checked);
  }

  function currentRegisterPlanLabel(values) {
    return orderPlanLabel({
      plan: values.plan,
      planDetail: values.planDetail,
    });
  }

  function currentRegisterSignInEmail(values) {
    return String(values.deliveryEmail || '').trim() || String(values.email || '').trim();
  }

  function listRefundableSourceOrders() {
    return (state.records || [])
      .map((record) => ({
        record,
        remainingNet: remainingRefundableNet(record),
      }))
      .filter((item) => item.remainingNet > 0)
      .sort((a, b) => {
        const emailCmp = orderSignInEmail(a.record).localeCompare(orderSignInEmail(b.record));
        if (emailCmp !== 0) return emailCmp;
        return orderPlanLabel(a.record).localeCompare(orderPlanLabel(b.record));
      });
  }

  function populateRefundOffsetSourceOptions() {
    const select = $('reg-refund-offset-source');
    if (!select) return;
    const previous = select.value;
    const options = listRefundableSourceOrders();
    select.innerHTML = '<option value="">请选择仍有可退余额的旧单</option>';
    options.forEach(({ record, remainingNet }) => {
      const option = document.createElement('option');
      option.value = record.id;
      const email = orderSignInEmail(record) || '未填交付号邮箱';
      const plan = orderPlanLabel(record) || '未填方案';
      const name = record.name || '未填客户';
      option.textContent = `${email} · ${plan} · ${name} (可退 ¥${formatPrice(remainingNet)})`;
      select.appendChild(option);
    });
    if (previous && options.some((item) => item.record.id === previous)) {
      select.value = previous;
    }
  }

  function readRefundOffsetDraft(values) {
    const companyReceived = Number(values.companyReceivedAmount);
    const cashRaw = String(($('reg-refund-offset-cash') || {}).value ?? '').trim();
    const cashPaidAmount = cashRaw === '' ? 0 : Number(cashRaw);
    const offsetAmount =
      Number.isFinite(companyReceived) && Number.isFinite(cashPaidAmount)
        ? Math.round((companyReceived - cashPaidAmount) * 100) / 100
        : NaN;
    const sourceOrderId = String(($('reg-refund-offset-source') || {}).value || '').trim();
    const source = (state.records || []).find((record) => record.id === sourceOrderId) || null;
    return {
      enabled: refundOffsetEnabled() && values.paid === '是',
      sourceOrderId,
      source,
      cashPaidAmount,
      offsetAmount,
      companyReceived,
      remainingNet: source ? remainingRefundableNet(source) : 0,
    };
  }

  function validateRefundOffsetDraft(values) {
    const errors = {};
    const draft = readRefundOffsetDraft(values);
    if (!draft.enabled) return { errors, draft, payload: null };
    if (!draft.sourceOrderId || !draft.source) {
      errors.sourceOrderId = '请选择要抵扣的旧订单';
    }
    if (!Number.isFinite(draft.cashPaidAmount) || draft.cashPaidAmount < 0) {
      errors.cashPaidAmount = '本次客户实际补付需为大于或等于 0 的数字';
    } else if (
      Number.isFinite(draft.companyReceived) &&
      draft.cashPaidAmount >= draft.companyReceived
    ) {
      errors.cashPaidAmount = '本次客户实际补付须小于公司实收首付';
    }
    if (!Number.isFinite(draft.offsetAmount) || draft.offsetAmount <= 0) {
      errors.offsetAmount = '旧单抵扣退款额需大于 0';
    } else if (draft.source && draft.offsetAmount > draft.remainingNet) {
      errors.offsetAmount = `旧单可退余额不足（当前可退 ¥${formatPrice(draft.remainingNet)}）`;
    }
    if (
      Number.isFinite(draft.companyReceived) &&
      Number.isFinite(draft.offsetAmount) &&
      Number.isFinite(draft.cashPaidAmount) &&
      Math.abs(draft.companyReceived - draft.offsetAmount - draft.cashPaidAmount) >= 0.01
    ) {
      errors.cashPaidAmount = '公司实收首付必须等于旧单抵扣退款额加本次客户实际补付';
    }
    return {
      errors,
      draft,
      payload:
        Object.keys(errors).length === 0
          ? {
              sourceOrderId: draft.sourceOrderId,
              offsetAmount: draft.offsetAmount,
              cashPaidAmount: draft.cashPaidAmount,
            }
          : null,
    };
  }

  function syncRefundOffsetUi() {
    const form = $('register-form');
    if (!form) return;
    const values = readFormValues(form);
    const paid = values.paid === '是';
    const toggleGroup = $('reg-refund-offset-toggle-group');
    const box = $('reg-refund-offset-box');
    const preview = $('reg-refund-offset-preview');
    const enabled = paid && refundOffsetEnabled();
    if (toggleGroup) toggleGroup.classList.toggle('hidden', !paid);
    if (!paid && $('reg-refund-offset-enabled')) {
      $('reg-refund-offset-enabled').checked = false;
    }
    if (box) box.classList.toggle('hidden', !enabled);
    if (!enabled) {
      if (preview) preview.classList.add('hidden');
      return;
    }

    populateRefundOffsetSourceOptions();
    const cashInput = $('reg-refund-offset-cash');
    if (cashInput && String(cashInput.value ?? '').trim() === '') {
      cashInput.value = '0';
    }
    const draft = readRefundOffsetDraft(values);
    if ($('reg-refund-offset-amount')) {
      $('reg-refund-offset-amount').value = Number.isFinite(draft.offsetAmount)
        ? String(draft.offsetAmount)
        : '';
    }

    const sourceEmail = draft.source ? orderSignInEmail(draft.source) || '未填交付号邮箱' : '';
    const sourcePlan = draft.source ? orderPlanLabel(draft.source) || '未填方案' : '';
    const newEmail = currentRegisterSignInEmail(values) || '待填交付号邮箱';
    const newPlan = currentRegisterPlanLabel(values) || '待填方案';
    const offsetText = Number.isFinite(draft.offsetAmount) ? formatPrice(draft.offsetAmount) : '—';
    const initialText = Number.isFinite(draft.companyReceived) ? formatPrice(draft.companyReceived) : '—';
    const cashText = Number.isFinite(draft.cashPaidAmount) ? formatPrice(draft.cashPaidAmount) : '—';
    if ($('reg-refund-offset-preview-old')) {
      $('reg-refund-offset-preview-old').textContent = draft.source
        ? `旧单 ${sourceEmail} (${sourcePlan})：Refund -¥${offsetText}`
        : '旧单：请先选择要抵扣的旧订单';
    }
    if ($('reg-refund-offset-preview-new')) {
      $('reg-refund-offset-preview-new').textContent = `新单 ${newEmail} (${newPlan})：Initial +¥${initialText}（含抵扣 ¥${offsetText} + 实付 ¥${cashText}）`;
    }
    if ($('reg-refund-offset-preview-cash')) {
      $('reg-refund-offset-preview-cash').textContent = `本次净增现金：+¥${cashText}`;
    }
    if (preview) preview.classList.remove('hidden');

    const liveErrors = validateRefundOffsetDraft(values).errors;
    form.querySelectorAll('[data-error-for="sourceOrderId"], [data-error-for="cashPaidAmount"], [data-error-for="offsetAmount"], [data-error-for="refundOffset"]').forEach((span) => {
      const field = span.getAttribute('data-error-for');
      span.textContent = liveErrors[field] || '';
    });
    const warn = $('reg-refund-offset-preview-warn');
    if (warn) {
      const warnText = Object.values(liveErrors)[0] || '';
      warn.textContent = warnText;
      warn.classList.toggle('hidden', !warnText);
    }
  }

  function renderTxBadgeHtml(record) {
    const summary = txSummaryFor(record.id);
    if (!summary) return '';
    const bits = [];
    if (summary.hasRefund) bits.push('<span class="tx-badge">有退款</span>');
    if (record.paid === '是') {
      bits.push(
        `<span class="tx-net-hint">公司实收 ${escapeHtml(formatPrice(summary.netReceived))}</span>`
      );
    }
    return bits.join('');
  }

  async function loadTransactions({ silent = false } = {}) {
    try {
      const data = await apiRequest('/api/transactions', { method: 'GET' });
      state.transactions = Array.isArray(data.transactions) ? data.transactions : [];
      state.txSummaries = data.summaries && typeof data.summaries === 'object' ? data.summaries : {};
    } catch (err) {
      state.transactions = [];
      state.txSummaries = {};
      if (!silent) showToast(err.message || '流水加载失败', 'error');
    }
  }

  function renderEditTransactionSummary(orderId) {
    const box = $('edit-tx-summary');
    if (!box) return;
    const record = state.records.find((r) => r.id === orderId);
    const summary = txSummaryFor(orderId);
    if (!record || !summary) {
      box.classList.add('hidden');
      return;
    }
    $('edit-tx-paid').textContent = formatTxMoney(summary.totalPaid, record.currency);
    $('edit-tx-refunded').textContent = formatTxMoney(summary.totalRefunded, record.currency);
    $('edit-tx-net').textContent = formatTxMoney(summary.netReceived, record.currency);
    box.classList.remove('hidden');
  }

  // Render 「同步后的具体计划」 as the same option chips used by the New/Edit Order form.
  function renderTxSyncPlanSelector(record, currentValue) {
    const container = $('tx-sync-plan-container');
    const hidden = $('tx-sync-plan');
    if (!container || !hidden) return;
    const plan = (record && record.plan) || '';
    const current = String(currentValue ?? (record && record.planDetail) ?? '').trim();
    const label = $('tx-sync-plan-label');
    const options = PLAN_OPTIONS_MAP[plan] || [];
    if (plan === 'TBD' || !options.length) {
      if (label) label.textContent = '同步后的具体计划 / 备注';
      hidden.value = current;
      container.innerHTML =
        '<input id="tx-sync-plan-text" type="text" maxlength="300" value="' +
        escapeHtml(current) +
        '" placeholder="同步后的具体计划" />';
      return;
    }
    if (label) label.textContent = '同步后的具体计划（' + plan + '）';
    const normalized = plan === 'Grok' && current === 'Preimum' ? 'Premium' : current;
    // Keep a legacy / custom value selectable so it is not silently changed.
    const list = normalized && !options.includes(normalized) ? [...options, normalized] : options;
    const chosen = normalized || options[0] || '';
    hidden.value = chosen;
    container.innerHTML =
      '<div class="detail-selector" role="radiogroup" aria-label="同步后的具体计划">' +
      list
        .map(
          (opt) =>
            '<label class="detail-chip"><input type="radio" name="txSyncPlanDetail" value="' +
            escapeHtml(opt) +
            '"' +
            (opt === chosen ? ' checked' : '') +
            ' /><span>' +
            escapeHtml(opt) +
            (options.includes(opt) ? '' : '（当前）') +
            '</span></label>'
        )
        .join('') +
      '</div>';
  }

  function txSyncPricePlaceholder(record) {
    const input = $('tx-sync-price');
    if (!input) return;
    if (!record || record.price === undefined || record.price === null || record.price === '') {
      input.placeholder = '留空保持原价';
      return;
    }
    const currency = record.currency || 'CNY';
    const shown = currency === 'CNY' ? '¥' + record.price : record.price + ' ' + currency;
    input.placeholder = '留空保持原价 ' + shown;
  }

  function currentTxType() {
    const checked = document.querySelector('#tx-form input[name="txType"]:checked');
    return checked ? checked.value : 'Upgrade';
  }

  function syncTxFormForType() {
    const type = currentTxType();
    const syncBox = $('tx-sync-box');
    const canSync = type === 'Upgrade' || type === 'Renewal';
    if (syncBox) syncBox.classList.toggle('hidden', !canSync);
    if (!canSync && $('tx-sync-parent')) $('tx-sync-parent').checked = false;
    const showFields = canSync && $('tx-sync-parent') && $('tx-sync-parent').checked;
    if ($('tx-sync-fields')) $('tx-sync-fields').classList.toggle('hidden', !showFields);
    if ($('tx-sync-plan-group')) $('tx-sync-plan-group').classList.toggle('hidden', type !== 'Upgrade');
    if ($('tx-notes')) {
      $('tx-notes').placeholder =
        type === 'Initial'
          ? '例如 旧订单补录公司实收首付'
          : type === 'Refund'
            ? '¥0 退款请填写对账说明，或上传截图'
            : '例如 Mid-cycle upgrade Max -> Ultra';
    }
    if ($('tx-notes-badge')) {
      const zeroRefund = type === 'Refund' && Number(($('tx-amount') || {}).value) === 0;
      $('tx-notes-badge').textContent = zeroRefund ? '备注或截图至少一项' : '选填';
      $('tx-notes-badge').className = zeroRefund ? 'req-badge' : 'opt-badge';
    }
  }

  function hasRealInitialTransaction(timeline) {
    return (timeline || []).some((tx) => tx && tx.type === 'Initial' && !tx.synthetic);
  }

  function syncInitialBackfillChip(timeline, record) {
    const chip = $('tx-type-initial-chip');
    const order = record || state.records.find((r) => r.id === state.txOrderId);
    const showLegacyBackfill = Boolean(
      order && order.paid === '是' && !hasRealInitialTransaction(timeline)
    );
    const editingTx = editingTransaction();
    const showInitialChip = showLegacyBackfill || Boolean(editingTx && editingTx.type === 'Initial');
    if (chip) chip.classList.toggle('hidden', !showInitialChip);
    const initialLabel = $('tx-type-initial-label');
    if (initialLabel) {
      initialLabel.textContent = editingTx && editingTx.type === 'Initial' ? '首付' : '补录首付（仅旧订单）';
    }
    const selector = document.querySelector('#tx-form .tx-type-selector');
    if (selector) selector.classList.toggle('is-three', !showInitialChip);
    if (!showInitialChip && currentTxType() === 'Initial') {
      const upgrade = document.querySelector('#tx-form input[name="txType"][value="Upgrade"]');
      if (upgrade) upgrade.checked = true;
      syncTxFormForType();
    }
  }

  function editingTransaction() {
    if (!state.editingTxId) return null;
    return (state.txTimeline || []).find((tx) => tx && tx.id === state.editingTxId && !tx.synthetic) || null;
  }

  function setTxFormEditChrome(isEditing) {
    const title = $('tx-form-title');
    const cancelBtn = $('tx-cancel-edit-btn');
    const submitBtn = $('tx-submit-btn');
    const note = $('tx-edit-screenshot-note');
    const form = $('tx-form');
    const editIdInput = $('tx-edit-id');
    if (title) title.textContent = isEditing ? '编辑流水' : '+ 记一笔';
    if (cancelBtn) cancelBtn.classList.toggle('hidden', !isEditing);
    if (submitBtn) submitBtn.textContent = isEditing ? '保存修改' : '保存这一笔';
    if (note) note.classList.toggle('hidden', !isEditing);
    if (form) form.classList.toggle('is-editing', isEditing);
    if (editIdInput) editIdInput.value = isEditing ? state.editingTxId || '' : '';
  }

  function highlightEditingTransactionCard() {
    document.querySelectorAll('#tx-timeline .tx-event').forEach((card) => {
      card.classList.toggle('is-editing', Boolean(state.editingTxId) && card.dataset.txId === state.editingTxId);
    });
  }

  function txModalBody() {
    return document.querySelector('#transactions-modal .modal-body');
  }

  function scrollTxModalToTop({ smooth = false } = {}) {
    const body = txModalBody();
    if (!body) return;
    if (smooth && typeof body.scrollTo === 'function') {
      body.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      body.scrollTop = 0;
    }
  }

  function exitTxEditMode({ restoreForm = true } = {}) {
    const wasEditing = Boolean(state.editingTxId);
    state.editingTxId = null;
    setTxFormEditChrome(false);
    highlightEditingTransactionCard();
    if (restoreForm && wasEditing) {
      const record = state.records.find((r) => r.id === state.txOrderId);
      if (record) {
        resetTxForm(record);
        syncInitialBackfillChip(state.txTimeline, record);
      } else {
        syncInitialBackfillChip(state.txTimeline);
      }
      scrollTxModalToTop({ smooth: true });
    } else {
      syncInitialBackfillChip(state.txTimeline);
    }
  }

  function startEditTransaction(txId) {
    const tx = (state.txTimeline || []).find((item) => item && item.id === txId && !item.synthetic);
    const record = state.records.find((r) => r.id === state.txOrderId);
    if (!tx || !record) {
      showToast('只能编辑已写入的流水', 'error');
      return;
    }
    state.editingTxId = tx.id;
    resetTxForm(record);
    state.editingTxId = tx.id;
    syncInitialBackfillChip(state.txTimeline, record);
    document.querySelectorAll('#tx-form input[name="txType"]').forEach((input) => {
      input.checked = input.value === tx.type;
    });
    if ($('tx-amount')) $('tx-amount').value = String(tx.amount ?? '');
    if ($('tx-date')) $('tx-date').value = tx.transactionDate || getTodayIsoDate();
    if ($('tx-plan')) $('tx-plan').value = tx.plan || '';
    if ($('tx-currency')) $('tx-currency').value = tx.currency || record.currency || 'CNY';
    if ($('tx-notes')) $('tx-notes').value = tx.notes || '';
    if ($('tx-sync-parent')) $('tx-sync-parent').checked = false;
    clearPendingScreenshot('tx');
    if ($('tx-form-error')) $('tx-form-error').classList.add('hidden');
    syncTxFormForType();
    setTxFormEditChrome(true);
    highlightEditingTransactionCard();
    const form = $('tx-form');
    if (form) form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderTransactionTimeline(timeline, currency) {
    const box = $('tx-timeline');
    if (!box) return;
    if (!timeline.length) {
      box.innerHTML = '<p class="muted-note">这笔订单还没有流水。</p>';
      return;
    }
    box.innerHTML = timeline
      .map((tx) => {
        const isRefund = tx.type === 'Refund';
        const amountText = `${isRefund ? '-' : '+'}${formatTxMoney(tx.amount, tx.currency || currency)}`;
        const shotHtml = renderTxShotChips(tx);
        const baselineNote =
          tx.synthetic &&
          !String(tx.notes || '').includes('尚未写入 Transactions') &&
          !String(tx.notes || '').includes('尚未写入公司实收流水')
            ? '<span class="cell-muted">尚未写入公司实收流水，暂按订单成交价显示</span>'
            : '';
        const baselineHint = tx.synthetic
          ? '<p class="tx-baseline-hint">点「补传首付截图」会切换到「补录首付（仅旧订单）」并定位到公司实收金额，请按公司实际到账填写。</p>'
          : '';
        const editBtn = tx.synthetic
          ? ''
          : `<button type="button" class="btn btn-outline btn-xs" data-edit-tx="${escapeHtml(tx.id)}">编辑</button>`;
        const appendBtn = tx.synthetic
          ? ''
          : `<button type="button" class="btn btn-outline btn-xs" data-append-tx="${escapeHtml(tx.id)}">追加截图</button>`;
        const backfillBtn = tx.synthetic
          ? '<button type="button" class="btn btn-primary btn-xs" data-backfill-initial="1">补传首付截图</button>'
          : '';
        const deleteBtn = tx.synthetic
          ? ''
          : `<button type="button" class="btn btn-danger btn-xs" data-delete-tx="${escapeHtml(tx.id)}">删除</button>`;
        const editingClass = !tx.synthetic && state.editingTxId === tx.id ? ' is-editing' : '';
        return `
          <article class="tx-event${tx.synthetic ? ' is-baseline' : ''}${editingClass}" data-tx-id="${escapeHtml(tx.id || '')}">
            <div class="tx-event-top">
              <div>
                <span class="tx-type-pill tx-type-${escapeHtml(tx.type)}">${escapeHtml(TX_TYPE_LABELS[tx.type] || tx.type)}</span>
                <span class="cell-mono">${escapeHtml(tx.transactionDate || '')}</span>
              </div>
              <div class="tx-event-amount ${isRefund ? 'is-refund' : ''}">${escapeHtml(amountText)}</div>
            </div>
            <div class="tx-event-meta">
              <span>计划 ${escapeHtml(tx.plan || '—')}</span>
              <span>操作人 ${escapeHtml(tx.operator || '—')}</span>
              ${tx.notes ? `<span>${escapeHtml(tx.notes)}</span>` : ''}
              ${baselineNote}
            </div>
            ${baselineHint}
            <div class="tx-event-actions">
              ${shotHtml}
              ${backfillBtn}
              ${editBtn}
              ${appendBtn}
              ${deleteBtn}
            </div>
          </article>
        `;
      })
      .join('');
  }

  function resetTxForm(record) {
    const form = $('tx-form');
    if (form) form.reset();
    state.editingTxId = null;
    setTxFormEditChrome(false);
    $('tx-order-id').value = record.id;
    $('tx-date').value = getTodayIsoDate();
    $('tx-currency').value = record.currency || 'CNY';
    $('tx-plan').value = record.planDetail || record.plan || '';
    renderTxSyncPlanSelector(record);
    txSyncPricePlaceholder(record);
    if ($('tx-sync-price')) $('tx-sync-price').value = '';
    $('tx-sync-renewal').value = OS.sheetDateToInputValue(record.nextRenewalDate);
    $('tx-sync-parent').checked = false;
    document.querySelectorAll('#tx-form input[name="txType"]').forEach((input) => {
      input.checked = input.value === 'Upgrade';
    });
    clearPendingScreenshot('tx');
    $('tx-form-error').classList.add('hidden');
    syncTxFormForType();
  }

  async function openTransactionsModal(recordId) {
    const record = state.records.find((r) => r.id === recordId);
    if (!record) return;
    state.txOrderId = recordId;
    state.editingTxId = null;
    $('transactions-modal-title').textContent = `收支流水 · ${record.name}`;
    $('transactions-modal-sub').textContent = `${record.plan} ${record.planDetail || ''} · ${record.id}`.trim();
    resetTxForm(record);
    state.txTimeline = [];
    syncInitialBackfillChip([], record);
    try {
      const data = await apiRequest(`/api/transactions?orderId=${encodeURIComponent(recordId)}`, { method: 'GET' });
      const currency = record.currency || 'CNY';
      $('tx-total-paid').textContent = formatTxMoney(data.totalPaid || 0, currency);
      $('tx-total-refunded').textContent = formatTxMoney(data.totalRefunded || 0, currency);
      $('tx-net-received').textContent = formatTxMoney(data.netReceived || 0, currency);
      const timeline = Array.isArray(data.timeline) ? data.timeline : [];
      state.txTimeline = timeline;
      renderTransactionTimeline(timeline, currency);
      syncInitialBackfillChip(timeline, record);
      const latestPlan = [...timeline].reverse().map((tx) => String(tx.plan || '').trim()).find(Boolean);
      if (latestPlan && $('tx-plan')) $('tx-plan').value = latestPlan;
      if (data.summaries) state.txSummaries = data.summaries;
    } catch (err) {
      showToast(err.message || '流水加载失败', 'error');
    }
    $('transactions-modal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    scrollTxModalToTop();
  }

  async function handleTxSubmit(e) {
    e.preventDefault();
    const record = state.records.find((r) => r.id === state.txOrderId);
    if (!record) return;
    const type = currentTxType();
    const amount = $('tx-amount').value;
    const transactionDate = $('tx-date').value;
    const errors = {};
    if (amount === '' || Number(amount) < 0 || !Number.isFinite(Number(amount))) {
      errors.amount = '请填写大于或等于 0 的金额';
    }
    if (!transactionDate) errors.transactionDate = '请选择交易日期';
    const syncChecked = Boolean($('tx-sync-parent') && $('tx-sync-parent').checked && (type === 'Upgrade' || type === 'Renewal'));
    const syncPriceRaw = $('tx-sync-price') ? $('tx-sync-price').value.trim() : '';
    if (syncChecked && syncPriceRaw !== '' && (!Number.isFinite(Number(syncPriceRaw)) || Number(syncPriceRaw) < 0)) {
      errors.syncPrice = '同步后的客户成交价需为大于或等于 0 的数字';
    }
    const pendingForProof = Array.isArray(state.pendingScreenshots.tx) ? state.pendingScreenshots.tx : [];
    const editingForProof = editingTransaction();
    const existingProofUrls = editingForProof ? txScreenshotUrls(editingForProof) : [];
    if (
      type === 'Refund' &&
      Number(amount) === 0 &&
      !$('tx-notes').value.trim() &&
      !pendingForProof.length &&
      !existingProofUrls.length
    ) {
      errors.notes = '¥0 退款需填写备注或上传截图，以免误记空白流水';
    }
    document.querySelectorAll('[data-tx-error-for]').forEach((el) => {
      el.textContent = errors[el.dataset.txErrorFor] || '';
    });
    if (Object.keys(errors).length) {
      $('tx-form-error').textContent = Object.values(errors)[0];
      $('tx-form-error').classList.remove('hidden');
      return;
    }

    const pending = Array.isArray(state.pendingScreenshots.tx) ? state.pendingScreenshots.tx : [];
    const editingTx = editingTransaction();
    const payload = {
      orderId: record.id,
      type,
      amount: Number(amount),
      currency: $('tx-currency').value || record.currency || 'CNY',
      transactionDate,
      plan: editingTx ? $('tx-plan').value.trim() : $('tx-plan').value.trim() || record.planDetail || '',
      notes: $('tx-notes').value.trim(),
      syncParent: Boolean($('tx-sync-parent').checked && (type === 'Upgrade' || type === 'Renewal')),
      syncPlanDetail: $('tx-sync-plan').value.trim(),
      // Blank keeps the order's current renewal date; otherwise convert YYYY-MM-DD -> DD/MM/YYYY.
      syncNextRenewalDate: OS.inputValueToSheetDate($('tx-sync-renewal').value, ''),
      syncPrice: syncChecked ? syncPriceRaw : '',
    };
    if (pending.length) {
      payload.screenshots = pending.map((shot) => ({
        data: shot.dataBase64,
        mime: shot.mimeType,
        fileName: shot.fileName,
        screenshotData: shot.dataBase64,
        screenshotMime: shot.mimeType,
      }));
    }
    if (editingTx) {
      const existingUrls = txScreenshotUrls(editingTx);
      payload.screenshotUrls = existingUrls;
      payload.screenshotUrl = existingUrls[0] || '';
      if (pending.length) payload.appendScreenshots = true;
    }

    const btn = $('tx-submit-btn');
    btn.disabled = true;
    try {
      const data = editingTx
        ? await apiRequest(`/api/transactions/${encodeURIComponent(editingTx.id)}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          })
        : await apiRequest('/api/transactions', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
      if (data.record) {
        const idx = state.records.findIndex((r) => r.id === data.record.id);
        if (idx !== -1) state.records[idx] = data.record;
      }
      await loadTransactions({ silent: true });
      renderKpisAndBadge();
      renderRecordsTable();
      await openTransactionsModal(record.id);
      if (!$('edit-modal').classList.contains('hidden')) {
        renderEditTransactionSummary(record.id);
        const latest = state.records.find((r) => r.id === record.id);
        if (latest) {
          $('edit-plan-detail-container') && populateEditForm(latest);
        }
      }
      showToast(editingTx ? '已更新该条流水' : data.message || '已记入流水', 'success');
    } catch (err) {
      $('tx-form-error').textContent = err.message || '保存失败';
      $('tx-form-error').classList.remove('hidden');
      showToast(err.message || '保存失败', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function prepareLegacyInitialBackfill() {
    const record = state.records.find((r) => r.id === state.txOrderId);
    if (!record) return;
    syncInitialBackfillChip(state.txTimeline, record);
    const initial = document.querySelector('#tx-form input[name="txType"][value="Initial"]');
    if (initial) {
      initial.checked = true;
      syncTxFormForType();
    }
    const baseline = (state.txTimeline || []).find((tx) => tx && tx.synthetic);
    if ($('tx-plan')) {
      $('tx-plan').value = (baseline && baseline.plan) || record.planDetail || record.plan || '';
    }
    const amountInput = $('tx-amount');
    if (amountInput) {
      amountInput.placeholder = '填公司实际到账金额';
      amountInput.focus();
      amountInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  async function handleBaselineInitialBackfill(files) {
    const record = state.records.find((r) => r.id === state.txOrderId);
    const baseline = (state.txTimeline || []).find((tx) => tx && tx.synthetic);
    if (!record || !baseline) {
      showToast('当前订单没有需要补传的首付基线', 'error');
      return;
    }
    const selected = Array.from(files || []).filter(Boolean);
    if (!selected.length) {
      showToast('请选择首付截图', 'error');
      return;
    }
    if (selected.length > 8) {
      showToast('每笔流水最多 8 张截图', 'error');
      return;
    }
    try {
      const screenshots = [];
      for (const file of selected) {
        const compressed = await compressScreenshotFile(file);
        screenshots.push({
          data: compressed.dataBase64,
          mime: compressed.mimeType,
          fileName: compressed.fileName,
        });
        if (compressed.previewUrl) URL.revokeObjectURL(compressed.previewUrl);
      }
      const existingUrls = txScreenshotUrls(baseline);
      const data = await apiRequest('/api/transactions', {
        method: 'POST',
        body: JSON.stringify({
          orderId: record.id,
          type: 'Initial',
          amount: Number(baseline.amount) || Number(record.price) || 0,
          currency: baseline.currency || record.currency || 'CNY',
          transactionDate: baseline.transactionDate || getTodayIsoDate(),
          plan: baseline.plan || record.planDetail || record.plan || '',
          notes: '补传首付截图',
          screenshotUrls: existingUrls,
          screenshots,
        }),
      });
      if (data.record) {
        const idx = state.records.findIndex((r) => r.id === data.record.id);
        if (idx !== -1) state.records[idx] = data.record;
      }
      await loadTransactions({ silent: true });
      renderKpisAndBadge();
      renderRecordsTable();
      await openTransactionsModal(record.id);
      if (!$('edit-modal').classList.contains('hidden')) {
        renderEditTransactionSummary(record.id);
        const latest = state.records.find((r) => r.id === record.id);
        if (latest) renderEditPaymentShot(latest);
      }
      showToast(data.message || '已写入首付流水', 'success');
    } catch (err) {
      showToast(err.message || '补传首付截图失败', 'error');
    }
  }

  async function handleDeleteTransaction(txId) {
    if (!txId || !window.confirm('确定删除这一笔流水吗？')) return;
    try {
      await apiRequest(`/api/transactions/${encodeURIComponent(txId)}`, { method: 'DELETE' });
      if (state.editingTxId === txId) exitTxEditMode({ restoreForm: false });
      await loadTransactions({ silent: true });
      renderRecordsTable();
      if (state.txOrderId) await openTransactionsModal(state.txOrderId);
      showToast('已删除该条流水', 'info');
    } catch (err) {
      showToast(err.message || '删除失败', 'error');
    }
  }

  function renderRecordsTable() {
    syncRenewalFilterUI();
    updateSortControlsUI();
    const list = getFilteredAndSortedRecords();
    const tbody = $('records-tbody');
    const mobileList = $('records-mobile-list');
    const emptyEl = $('records-empty');
    const tableEl = $('records-table');

    const renewalPrefix = state.filters.upcomingRenewal ? '【即将续费】' : '';
    $('table-showing-text').textContent = `${renewalPrefix}显示 ${list.length} / ${state.records.length} 条记录`;

    if (list.length === 0) {
      tbody.innerHTML = '';
      mobileList.innerHTML = '';
      tableEl.classList.add('hidden');
      mobileList.classList.add('hidden');
      emptyEl.classList.remove('hidden');
      const descEl = $('empty-state-desc');
      if (descEl) {
        descEl.textContent = state.filters.upcomingRenewal
          ? '未来 5 天内暂无需要续费的账号，点「重置」可查看全部用户。'
          : '当前没有匹配的用户记录，可调整筛选或登记一位新用户。';
      }
      return;
    }

    tableEl.classList.remove('hidden');
    mobileList.classList.remove('hidden');
    emptyEl.classList.add('hidden');

    tbody.innerHTML = list
      .map((r) => {
        const soon = isUpcomingRenewal(r);
        const customerEmailHtml = r.email
          ? `<span class="cell-email" title="${escapeHtml(r.email)}">${escapeHtml(r.email)}</span>`
          : `<span class="cell-muted">—</span>`;
        const wechatHtml = r.wechat
          ? `<span>${escapeHtml(r.wechat)}</span>`
          : `<span class="cell-muted">—</span>`;
        const telegramHtml = r.telegram
          ? `<span>${escapeHtml(r.telegram)}</span>`
          : `<span class="cell-muted">—</span>`;
        const phoneHtml = r.phone
          ? `<span class="cell-mono">${escapeHtml(r.phone)}</span>`
          : `<span class="cell-muted">—</span>`;
        const priceHtml =
          Number(r.price) === 0
            ? `<span class="cell-muted">0（待定）</span>`
            : `${escapeHtml(formatPrice(r.price))}`;
        const dateHtml =
          r.startDate === '0'
            ? `<span class="cell-muted">0</span>`
            : `<span class="cell-mono">${escapeHtml(r.startDate)}</span>`;
        const renewalHtml =
          !r.nextRenewalDate || r.nextRenewalDate === '0'
            ? `<span class="cell-muted">0</span>`
            : `<span class="cell-mono">${escapeHtml(r.nextRenewalDate)}</span>${renderRenewalBadgeHtml(r.nextRenewalDate)}`;
        const emailHtml =
          r.delivered === '是' && r.deliveryEmail
            ? `<span class="cell-email" title="${escapeHtml(r.deliveryEmail)}">${escapeHtml(r.deliveryEmail)}</span>`
            : `<span class="cell-muted">—</span>`;
        const statusHtml =
          r.delivered === '是' && r.accountStatus
            ? `<span class="acct-badge ${r.accountStatus === 'ON' ? 'acct-on' : 'acct-off'}">${r.accountStatus === 'ON' ? '● ON' : '○ OFF'}</span>`
            : `<span class="cell-muted">—</span>`;
        const operatorHtml = r.updatedBy
          ? `<span class="cell-muted">${escapeHtml(r.updatedBy)}</span>`
          : `<span class="cell-muted">—</span>`;
        const planDetailHtml = r.planDetail
          ? `<span class="plan-detail-tag" title="${escapeHtml(r.planDetail)}">${escapeHtml(r.planDetail)}</span>`
          : `<span class="cell-muted">—</span>`;

        return `
          <tr data-record-id="${escapeHtml(r.id)}" class="${soon ? 'row-renewal-soon' : ''}">
            <td class="cell-name">${escapeHtml(r.name)}</td>
            <td>${customerEmailHtml}</td>
            <td>${wechatHtml}</td>
            <td>${telegramHtml}</td>
            <td>${phoneHtml}</td>
            <td><span class="plan-pill plan-${escapeHtml(r.plan)}">${escapeHtml(r.plan)}</span></td>
            <td>${planDetailHtml}</td>
            <td class="cell-price">${priceHtml}${renderTxBadgeHtml(r)}</td>
            <td class="cell-mono"><strong>${escapeHtml(r.currency)}</strong></td>
            <td>
              ${renderPaidBadgeHtml(r, false)}
            </td>
            <td>
              <span class="yn-badge ${r.delivered === '是' ? 'yn-yes' : 'yn-no'}">
                ${r.delivered === '是' ? '是' : '否'}
              </span>
            </td>
            <td>
              <span class="yn-badge ${r.warrantyTier === 'Yes' ? 'yn-yes' : r.warrantyTier === 'No' ? 'yn-no' : ''}">
                ${escapeHtml(warrantyTierLabel(r.warrantyTier))}
              </span>
            </td>
            <td>${renderScreenshotCell(r.paymentScreenshot)}</td>
            <td>${emailHtml}</td>
            <td>${statusHtml}</td>
            <td>${dateHtml}</td>
            <td>${renewalHtml}</td>
            <td>${operatorHtml}</td>
            <td>
              <div class="row-actions">
                <button type="button" class="btn btn-outline btn-xs" data-action="tx" data-id="${escapeHtml(r.id)}">
                  流水
                </button>
                <button type="button" class="btn btn-outline btn-xs" data-action="edit" data-id="${escapeHtml(r.id)}">
                  修改
                </button>
                <button type="button" class="btn btn-danger btn-xs" data-action="delete" data-id="${escapeHtml(r.id)}">
                  删除
                </button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    mobileList.innerHTML = list
      .map((r) => {
        const soon = isUpcomingRenewal(r);
        const currency = escapeHtml(r.currency || 'CNY');
        const priceText =
          Number(r.price) === 0 ? '0（待定）' : escapeHtml(formatPrice(r.price));
        const summary = txSummaryFor(r.id);
        const netHtml =
          summary && Number.isFinite(Number(summary.netReceived))
            ? `${currency} ${escapeHtml(formatPrice(summary.netReceived))}`
            : '<span class="cell-muted">—</span>';
        const refundHtml = summary && summary.hasRefund ? '<span class="tx-badge">有退款</span>' : '';
        const planLabel = escapeHtml(orderPlanLabel(r) || r.plan || '—');
        const isDelivered = r.delivered === '是';
        const status = isDelivered ? String(r.accountStatus || '').toUpperCase() : '';
        const statusBadgeHtml = status
          ? `<button type="button" class="acct-badge mc-status-badge ${status === 'ON' ? 'acct-on' : 'acct-off'}" data-action="edit" data-id="${escapeHtml(r.id)}" title="在「修改」中调整 ON / OFF">${status === 'ON' ? '● ON' : '○ OFF'}</button>`
          : '';
        const warrantyClass = r.warrantyTier === 'Yes' ? 'yn-yes' : r.warrantyTier === 'No' ? 'yn-no' : '';
        const renewalText =
          !r.nextRenewalDate || r.nextRenewalDate === '0'
            ? '0（待定）'
            : `${escapeHtml(r.nextRenewalDate)}${renderRenewalBadgeHtml(r.nextRenewalDate)}`;
        const startText = r.startDate === '0' ? '0（待定）' : escapeHtml(r.startDate || '—');
        const deliveryEmailHtml =
          isDelivered && r.deliveryEmail
            ? `<button type="button" class="mc-copy-btn cell-mono" data-copy-text="${escapeHtml(r.deliveryEmail)}" data-copy-label="交付号邮箱"><span>${escapeHtml(r.deliveryEmail)}</span><span class="mc-copy-hint">复制</span></button>`
            : '<span class="cell-muted">—</span>';
        const contactBits = [];
        if (r.email) {
          contactBits.push(
            `<button type="button" class="mc-copy-btn cell-mono" data-copy-text="${escapeHtml(r.email)}" data-copy-label="Email"><span>${escapeHtml(r.email)}</span><span class="mc-copy-hint">复制</span></button>`
          );
        }
        if (r.wechat) contactBits.push(`<span>微信 ${escapeHtml(r.wechat)}</span>`);
        if (r.telegram) contactBits.push(`<span>TG ${escapeHtml(r.telegram)}</span>`);
        if (r.phone) {
          contactBits.push(
            `<a class="mc-link cell-mono" href="tel:${escapeHtml(String(r.phone).replace(/\s+/g, ''))}">${escapeHtml(r.phone)}</a>`
          );
        }
        const contactHtml = contactBits.length
          ? `<div class="mc-contact">${contactBits.join('<span class="mc-contact-sep" aria-hidden="true">·</span>')}</div>`
          : '';
        const tbdHtml =
          r.plan === 'TBD' && r.planDetail
            ? `<div class="mc-contact"><span class="mc-meta-label">TBD 备注</span> <span>${escapeHtml(r.planDetail)}</span></div>`
            : '';
        const shotHref = screenshotHref(r.paymentScreenshot);
        const shotBtnHtml = shotHref
          ? `<button type="button" class="btn btn-outline btn-sm" data-view-screenshot="${escapeHtml(shotHref)}">截图</button>`
          : '';

        return `
          <article class="record-mobile-card ${soon ? 'card-renewal-soon' : ''} ${status === 'OFF' ? 'card-status-off' : ''}" data-record-id="${escapeHtml(r.id)}">
            <div class="mc-top">
              <div class="mc-name">${escapeHtml(r.name)}</div>
              <div class="mc-badges">
                <span class="plan-pill plan-${escapeHtml(r.plan)}">${planLabel}</span>
                <span class="yn-badge ${warrantyClass}">${escapeHtml(warrantyTierLabel(r.warrantyTier))}</span>
                ${statusBadgeHtml}
              </div>
            </div>

            <div class="mc-chip-row">
              ${renderPaidBadgeHtml(r, true)}
              <span class="yn-badge ${isDelivered ? 'yn-yes' : 'yn-no'}">交付：${isDelivered ? '是' : '否'}</span>
              ${refundHtml}
            </div>

            <div class="mc-money-row">
              <div class="mc-money">
                <span class="mc-meta-label">成交价</span>
                <strong class="mc-price">${currency} ${priceText}</strong>
              </div>
              <div class="mc-money">
                <span class="mc-meta-label">公司实收净额</span>
                <strong class="mc-net">${netHtml}</strong>
              </div>
            </div>

            <div class="mc-meta-grid">
              <div class="mc-meta-item mc-meta-item-full">
                <span class="mc-meta-label">交付号邮箱</span>
                <span class="mc-meta-val">${deliveryEmailHtml}</span>
              </div>
              <div class="mc-meta-item">
                <span class="mc-meta-label">开始时间</span>
                <span class="mc-meta-val cell-mono">${startText}</span>
              </div>
              <div class="mc-meta-item">
                <span class="mc-meta-label">到期 / 下次续费</span>
                <span class="mc-meta-val cell-mono">${renewalText}</span>
              </div>
            </div>
            ${contactHtml}
            ${tbdHtml}

            <div class="mc-actions">
              <button type="button" class="btn btn-outline btn-sm" data-action="tx" data-id="${escapeHtml(r.id)}">
                收支流水
              </button>
              <button type="button" class="btn btn-outline btn-sm" data-action="edit" data-id="${escapeHtml(r.id)}">
                修改
              </button>
              ${shotBtnHtml}
              <button type="button" class="btn btn-danger btn-sm mc-delete-btn" data-action="delete" data-id="${escapeHtml(r.id)}">
                删除
              </button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function pricingLooksOutdated(err) {
    const message = String((err && err.message) || '');
    return (
      /未知操作/.test(message) ||
      /getPricing/.test(message) ||
      /未知接口路径/.test(message) ||
      /尚未支持读取 Pricing/.test(message)
    );
  }

  function setPricingStatus(message, kind) {
    const el = $('pricing-status');
    if (!el) return;
    if (!message) {
      el.className = 'pricing-status hidden';
      el.textContent = '';
      return;
    }
    el.className = `pricing-status is-${kind || 'loading'}`;
    el.textContent = message;
  }

  function renderPricingTerms(section) {
    const terms = Array.isArray(section.terms) ? section.terms : [];
    if (!terms.length) return '<p class="muted-note" style="padding:12px 14px;margin:0;">暂无条款。</p>';
    return `<dl class="pricing-terms">${terms
      .map(
        (item) => `
          <div class="pricing-term">
            <dt>${escapeHtml(item.term || '—')}</dt>
            <dd>${escapeHtml(item.details || '—')}</dd>
          </div>`
      )
      .join('')}</dl>`;
  }

  function renderPricingTable(section) {
    const headers = Array.isArray(section.headers) ? section.headers : [];
    const rows = Array.isArray(section.rows) ? section.rows : [];
    if (!headers.length && !rows.length) {
      return '<p class="muted-note" style="padding:12px 14px;margin:0;">暂无定价行。</p>';
    }

    const headHtml = headers.length
      ? `<thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>`
      : '';
    const bodyHtml = `<tbody>${rows
      .map(
        (row) =>
          `<tr>${(row || [])
            .map((cell) => `<td>${escapeHtml(cell || '—')}</td>`)
            .join('')}</tr>`
      )
      .join('')}</tbody>`;

    const cardsHtml = rows
      .map((row) => {
        const title = (row && row[0]) || '—';
        const fields = headers.length ? headers : (row || []).map((_, idx) => `列 ${idx + 1}`);
        return `
          <article class="pricing-card">
            <h5>${escapeHtml(title)}</h5>
            ${fields
              .slice(1)
              .map(
                (label, idx) => `
                  <div class="pricing-card-row">
                    <span>${escapeHtml(label)}</span>
                    <strong>${escapeHtml((row && row[idx + 1]) || '—')}</strong>
                  </div>`
              )
              .join('')}
          </article>`;
      })
      .join('');

    return `
      <div class="pricing-table-wrap">
        <table class="pricing-table">${headHtml}${bodyHtml}</table>
      </div>
      <div class="pricing-cards">${cardsHtml}</div>
    `;
  }

  function renderPricing(data) {
    const titleEl = $('pricing-modal-title');
    const subtitleEl = $('pricing-modal-subtitle');
    const contentEl = $('pricing-content');
    const title = (data && data.title) || 'Official Sales Pricing';
    const subtitle = (data && data.subtitle) || '读取 Google Sheet 的 Pricing 标签页';
    titleEl.textContent = title;
    subtitleEl.textContent = subtitle;

    const sections = Array.isArray(data && data.sections) ? data.sections : [];
    if (!sections.length) {
      contentEl.innerHTML = `
        <p class="muted-note">Pricing 标签页目前没有可显示的定价内容。</p>
      `;
      return;
    }

    const fetchedAt = data && data.fetchedAt ? new Date(data.fetchedAt) : null;
    const fetchedLabel =
      fetchedAt && !Number.isNaN(fetchedAt.getTime())
        ? `更新于 ${formatTimeHHMMSS(fetchedAt)}`
        : '已读取最新定价';

    contentEl.innerHTML = `
      <div class="pricing-meta">${escapeHtml(fetchedLabel)} · 来源 ${escapeHtml(
        (data && data.sheetName) || 'Pricing'
      )}</div>
      ${sections
        .map((section) => {
          const body =
            section.kind === 'terms' ? renderPricingTerms(section) : renderPricingTable(section);
          return `
            <section class="pricing-section">
              <h4 class="pricing-section-title">${escapeHtml(section.title || 'Pricing')}</h4>
              ${body}
            </section>`;
        })
        .join('')}
    `;
  }

  async function loadPricing({ notify = false } = {}) {
    if (state.isLoadingPricing) return;
    state.isLoadingPricing = true;
    const refreshBtn = $('refresh-pricing-btn');
    if (refreshBtn) refreshBtn.disabled = true;
    setPricingStatus('正在读取最新官方定价...', 'loading');
    try {
      const data = await apiRequest('/api/pricing');
      state.pricing = data;
      renderPricing(data);
      syncCompanyReceivedField();
      if (data && data.source === 'local-preview') {
        setPricingStatus(
          '当前为本地预览。连接 Google Sheet 并重新部署 Apps Script 后，将显示 Pricing 标签页的实时官方定价。',
          'preview'
        );
      } else {
        setPricingStatus('', '');
      }
      if (notify) showToast('已刷新官方定价', 'success');
    } catch (err) {
      const outdated = pricingLooksOutdated(err);
      const message = outdated
        ? 'Apps Script 尚未更新到支持 Pricing 的版本。请将最新 Code.gs 粘贴保存，并在「部署 → 管理部署 → 编辑 → 新版本」中重新部署。'
        : err.message || '读取定价失败，请稍后重试。';
      setPricingStatus(message, 'error');
      $('pricing-content').innerHTML = '';
      if (notify || outdated) showToast(message, 'error');
    } finally {
      state.isLoadingPricing = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function openPricingModal() {
    $('pricing-modal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    if (state.pricing) renderPricing(state.pricing);
    loadPricing();
  }

  function cycleQuip() {
    state.quipIndex = (state.quipIndex + 1) % GOODSIR_QUIPS.length;
    $('quip-bubble').textContent = GOODSIR_QUIPS[state.quipIndex];
  }

  function toggleUpcomingRenewalFilter() {
    state.filters.upcomingRenewal = !state.filters.upcomingRenewal;
    renderRecordsTable();
  }

  // --- Event Wiring ---
  function bindEvents() {
    $('login-form').addEventListener('submit', handleLoginSubmit);
    $('toggle-password-btn').addEventListener('click', () => {
      const input = $('login-password');
      input.type = input.type === 'password' ? 'text' : 'password';
    });
    $('logout-btn').addEventListener('click', handleLogout);

    $('admins-manage-btn').addEventListener('click', openAdminsModal);
    $('menu-pricing').addEventListener('click', openPricingModal);
    $('pricing-nav-btn').addEventListener('click', openPricingModal);
    $('mobile-menu-pricing').addEventListener('click', openPricingModal);
    $('refresh-pricing-btn').addEventListener('click', () => loadPricing({ notify: true }));
    $('add-admin-form').addEventListener('submit', handleAddAdminSubmit);
    $('admins-list').addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-delete-admin]');
      if (!delBtn) return;
      handleRemoveAdmin(delBtn.dataset.deleteAdmin);
    });

    $('reload-conflict-record-btn').addEventListener('click', () => {
      if (state.conflictLatestRecord) {
        populateEditForm(state.conflictLatestRecord);
        showToast('已加载最新数据，可重新编辑保存', 'info');
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (
        document.visibilityState === 'visible' &&
        state.user &&
        Date.now() - state.lastSyncAt > MIN_VISIBILITY_REFRESH_GAP_MS
      ) {
        loadRecords({ silent: true });
      }
    });

    document.querySelectorAll('.menu-btn, .bottom-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!btn.dataset.tab) return;
        switchTab(btn.dataset.tab);
      });
    });
    $('goto-register-btn').addEventListener('click', () => switchTab('register'));
    $('empty-register-btn').addEventListener('click', () => switchTab('register'));
    $('refresh-records-btn').addEventListener('click', () => loadRecords({ notify: true }));

    $('goodsir-avatar-btn').addEventListener('click', () => {
      cycleQuip();
      showToast(GOODSIR_QUIPS[state.quipIndex], 'info');
    });
    $('quip-bubble').addEventListener('click', cycleQuip);

    $('storage-status-btn').addEventListener('click', () => {
      $('sheets-modal').classList.remove('hidden');
      document.body.style.overflow = 'hidden';
    });

    const forceUpdateBtn = $('force-update-btn');
    if (forceUpdateBtn) {
      forceUpdateBtn.addEventListener('click', forceClearCacheAndReload);
    }

    // Register form cascading controls
    const regForm = $('register-form');
    renderPlanDetailControl('reg', 'Claude', 'Pro');
    syncDeliveryExtraVisibility('reg', '否');
    syncPaymentScreenshotRequirement('reg', '否');
    applyDefaultTakeCommission();
    syncCompanyReceivedField();
    regForm.addEventListener('submit', handleRegisterSubmit);
    regForm.addEventListener('input', (e) => {
      if (e.target && e.target.name === 'companyReceivedAmount' && !state.applyingAutoCompanyReceived) {
        // Clearing the field drops the manual override so auto-calculation resumes.
        state.companyReceivedManualOverride = String(e.target.value ?? '').trim() !== '';
      }
      if (e.target && (e.target.name === 'price' || e.target.name === 'currency')) {
        syncCompanyReceivedField();
      } else if (e.target && e.target.name === 'companyReceivedAmount') {
        syncCompanyReceivedField();
      }
      updatePreviewSlip();
      syncRefundOffsetUi();
    });
    regForm.addEventListener('change', (e) => {
      if (e.target && e.target.name === 'plan') {
        renderPlanDetailControl('reg', e.target.value, '');
      }
      if (e.target && e.target.name === 'delivered') {
        syncDeliveryExtraVisibility('reg', e.target.value);
      }
      if (e.target && e.target.name === 'takeCommission') {
        syncCompanyReceivedField();
      }
      if (e.target && e.target.name === 'paid') {
        syncPaymentScreenshotRequirement('reg', e.target.value);
        if (e.target.value !== '是') {
          clearScreenshotFieldError('reg');
          state.companyReceivedManualOverride = false;
        }
        syncCompanyReceivedField();
      }
      if (
        e.target &&
        (e.target.name === 'plan' || e.target.name === 'planDetail' || e.target.name === 'warrantyTier')
      ) {
        syncCompanyReceivedField();
      }
      updatePreviewSlip();
      syncRefundOffsetUi();
    });
    const refundOffsetToggle = $('reg-refund-offset-enabled');
    if (refundOffsetToggle) {
      refundOffsetToggle.addEventListener('change', () => {
        if (refundOffsetToggle.checked && $('reg-refund-offset-cash') && !$('reg-refund-offset-cash').value) {
          $('reg-refund-offset-cash').value = '0';
        }
        syncRefundOffsetUi();
      });
    }
    const refundOffsetSource = $('reg-refund-offset-source');
    if (refundOffsetSource) {
      refundOffsetSource.addEventListener('change', () => syncRefundOffsetUi());
    }
    const refundOffsetCash = $('reg-refund-offset-cash');
    if (refundOffsetCash) {
      refundOffsetCash.addEventListener('input', () => {
        state.refundOffsetCashManual = true;
        syncRefundOffsetUi();
      });
    }
    const recalcCompanyReceivedBtn = $('reg-recalc-company-received');
    if (recalcCompanyReceivedBtn) {
      recalcCompanyReceivedBtn.addEventListener('click', () => {
        syncCompanyReceivedField({ force: true });
        updatePreviewSlip();
      });
    }
    $('reset-register-btn').addEventListener('click', () => {
      resetRegisterForm('CNY');
      showToast('表单已清空', 'info');
    });

    // Global helper buttons (set 0, set today, +1 month, currency pill, copy, close modal)
    document.addEventListener('click', (e) => {
      const setTargetBtn = e.target.closest('[data-set-target]');
      if (setTargetBtn) {
        const input = $(setTargetBtn.dataset.setTarget);
        if (input) {
          input.value = setTargetBtn.dataset.setValue;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
      }

      const todayBtn = e.target.closest('[data-set-today]');
      if (todayBtn) {
        const input = $(todayBtn.dataset.setToday);
        if (input) {
          input.value = input.type === 'date' ? OS.todayYmdHK() : getTodayDDMMYYYY();
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
      }

      const plusMonthBtn = e.target.closest('[data-plus-month-for]');
      if (plusMonthBtn) {
        const targetInput = $(plusMonthBtn.dataset.plusMonthFor);
        const baseInput = $(plusMonthBtn.dataset.baseDate);
        if (targetInput) {
          const baseRaw = baseInput ? baseInput.value : '';
          const baseSheet = baseInput && baseInput.type === 'date' ? OS.inputValueToSheetDate(baseRaw, '') : baseRaw;
          const plusSheet = addOneMonthFromDDMMYYYY(baseSheet);
          targetInput.value = targetInput.type === 'date' ? OS.sheetDateToInputValue(plusSheet) : plusSheet;
          targetInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
      }

      const curBtn = e.target.closest('[data-currency-for]');
      if (curBtn) {
        const input = $(curBtn.dataset.currencyFor);
        if (input) {
          input.value = curBtn.dataset.val;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
      }

      const copyBtn = e.target.closest('[data-copy-text]');
      if (copyBtn) {
        copyToClipboard(copyBtn.dataset.copyText, copyBtn.dataset.copyLabel || '内容');
        return;
      }

      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn) {
        closeModal(closeBtn.dataset.closeModal);
        return;
      }

      if (e.target.classList && e.target.classList.contains('modal-overlay')) {
        closeModal(e.target.id);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const openModals = Array.from(document.querySelectorAll('.modal-overlay:not(.hidden)'));
        const topModal = openModals[openModals.length - 1];
        if (topModal) closeModal(topModal.id);
      }
    });

    // Sorting
    document.querySelectorAll('.sort-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const field = btn.dataset.sortField;
        if (state.sortField === field) {
          state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          state.sortField = field;
          state.sortDir = 'asc';
        }
        renderRecordsTable();
      });
    });

    $('mobile-sort-select').addEventListener('change', (e) => {
      const val = e.target.value;
      state.sortField = val || null;
      state.sortDir = 'asc';
      renderRecordsTable();
    });
    $('mobile-sort-dir-btn').addEventListener('click', () => {
      if (!state.sortField) return;
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      renderRecordsTable();
    });

    // Filters & Upcoming Renewal Toggle
    $('filter-upcoming-renewal-btn').addEventListener('click', toggleUpcomingRenewalFilter);
    $('kpi-renewal-card').addEventListener('click', toggleUpcomingRenewalFilter);
    $('kpi-unpaid-card').addEventListener('click', () => {
      state.filters.paid = state.filters.paid === '否' ? 'ALL' : '否';
      $('filter-paid').value = state.filters.paid;
      renderKpisAndBadge();
      renderRecordsTable();
    });

    $('search-input').addEventListener('input', (e) => {
      state.filters.search = e.target.value;
      renderRecordsTable();
    });
    $('filter-plan').addEventListener('change', (e) => {
      state.filters.plan = e.target.value;
      renderRecordsTable();
    });
    $('filter-paid').addEventListener('change', (e) => {
      state.filters.paid = e.target.value;
      renderRecordsTable();
    });
    $('filter-delivered').addEventListener('change', (e) => {
      state.filters.delivered = e.target.value;
      renderRecordsTable();
    });
    $('clear-filters-btn').addEventListener('click', () => {
      state.filters = {
        search: '',
        plan: 'ALL',
        paid: 'ALL',
        delivered: 'ALL',
        upcomingRenewal: false,
      };
      state.sortField = null;
      state.sortDir = 'asc';
      $('search-input').value = '';
      $('filter-plan').value = 'ALL';
      $('filter-paid').value = 'ALL';
      $('filter-delivered').value = 'ALL';
      renderRecordsTable();
      showToast('已重置筛选和排序', 'info');
    });

    // Edit & Delete
    const handleRecordActionClick = (e) => {
      const shotBtn = e.target.closest('[data-view-screenshot]');
      if (shotBtn) {
        openScreenshotModal(shotBtn.dataset.viewScreenshot);
        return;
      }
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === 'edit') openEditModal(id);
      if (action === 'delete') openDeleteModal(id);
      if (action === 'tx') openTransactionsModal(id);
    };
    $('records-tbody').addEventListener('click', handleRecordActionClick);
    $('records-mobile-list').addEventListener('click', handleRecordActionClick);

    const regScreenshotInput = $('reg-screenshot');
    if (regScreenshotInput) {
      regScreenshotInput.addEventListener('change', () => {
        handleScreenshotFileChange('reg', regScreenshotInput.files && regScreenshotInput.files[0]);
      });
    }
    const txInput = $('tx-screenshot');
    if (txInput) {
      txInput.addEventListener('change', () => {
        const files = Array.from(txInput.files || []);
        txInput.value = '';
        addPendingTxScreenshots(files);
      });
    }
    const txBaselineInput = $('tx-baseline-screenshot');
    if (txBaselineInput) {
      txBaselineInput.addEventListener('change', async () => {
        const files = Array.from(txBaselineInput.files || []);
        txBaselineInput.value = '';
        if (!files.length) return;
        await handleBaselineInitialBackfill(files);
      });
    }
    const txAppendInput = $('tx-append-screenshot');
    if (txAppendInput) {
      txAppendInput.addEventListener('change', async () => {
        const txId = state.appendTxId;
        const files = Array.from(txAppendInput.files || []);
        txAppendInput.value = '';
        if (!txId || !files.length) return;
        try {
          const screenshots = [];
          for (const file of Array.from(files)) {
            const compressed = await compressScreenshotFile(file);
            screenshots.push({
              data: compressed.dataBase64,
              mime: compressed.mimeType,
              fileName: compressed.fileName,
            });
            if (compressed.previewUrl) URL.revokeObjectURL(compressed.previewUrl);
          }
          await apiRequest(`/api/transactions/${encodeURIComponent(txId)}`, {
            method: 'PUT',
            body: JSON.stringify({ appendScreenshots: true, screenshots }),
          });
          if (state.txOrderId) await openTransactionsModal(state.txOrderId);
          showToast('已追加截图', 'success');
        } catch (err) {
          showToast(err.message || '追加截图失败', 'error');
        } finally {
          state.appendTxId = null;
        }
      });
    }
    const txDrop = $('tx-screenshot-drop');
    if (txDrop) {
      ['dragenter', 'dragover'].forEach((evt) => {
        txDrop.addEventListener(evt, (e) => {
          e.preventDefault();
          txDrop.classList.add('is-drop');
        });
      });
      ['dragleave', 'drop'].forEach((evt) => {
        txDrop.addEventListener(evt, (e) => {
          e.preventDefault();
          txDrop.classList.remove('is-drop');
        });
      });
      txDrop.addEventListener('drop', (e) => {
        if (e.dataTransfer && e.dataTransfer.files) addPendingTxScreenshots(e.dataTransfer.files);
      });
    }
    document.addEventListener('click', (e) => {
      const removeTxShot = e.target.closest('[data-remove-tx-shot]');
      if (removeTxShot) {
        const idx = Number(removeTxShot.dataset.removeTxShot);
        const pending = Array.isArray(state.pendingScreenshots.tx) ? state.pendingScreenshots.tx : [];
        const removed = pending.splice(idx, 1)[0];
        if (removed && removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        state.pendingScreenshots.tx = pending;
        renderTxPendingPreviews();
        return;
      }
      const removeShutdownShot = e.target.closest('[data-remove-shutdown-shot]');
      if (removeShutdownShot) {
        const idx = Number(removeShutdownShot.dataset.removeShutdownShot);
        const pending = pendingShutdownScreenshots('refund');
        const removed = pending.splice(idx, 1)[0];
        if (removed && removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        state.pendingScreenshots.shutdown = pending;
        renderShutdownPendingPreviews('refund');
        return;
      }
      const removeShutdownNoRefundShot = e.target.closest('[data-remove-shutdown-norefund-shot]');
      if (removeShutdownNoRefundShot) {
        const idx = Number(removeShutdownNoRefundShot.dataset.removeShutdownNorefundShot);
        const pending = pendingShutdownScreenshots('no_refund');
        const removed = pending.splice(idx, 1)[0];
        if (removed && removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        state.pendingScreenshots.shutdownNorefund = pending;
        renderShutdownPendingPreviews('no_refund');
        return;
      }
      const clearBtn = e.target.closest('[data-clear-screenshot]');
      if (!clearBtn) return;
      clearPendingScreenshot(clearBtn.dataset.clearScreenshot);
    });

    $('edit-form').addEventListener('change', (e) => {
      if (e.target && e.target.name === 'plan') {
        renderPlanDetailControl('edit', e.target.value, '');
      }
      if (e.target && e.target.name === 'delivered') {
        syncDeliveryExtraVisibility('edit', e.target.value);
      }
      if (
        e.target &&
        (e.target.name === 'accountStatus' ||
          e.target.name === 'paid' ||
          e.target.name === 'delivered' ||
          e.target.name === 'shutdownRefundMode' ||
          e.target.name === 'shutdownRefundReason')
      ) {
        if (e.target.name === 'accountStatus' && e.target.value === 'ON') {
          resetShutdownRefundUi();
        }
        if (e.target.name === 'shutdownRefundMode' || e.target.name === 'shutdownRefundReason') {
          clearShutdownRefundErrors();
        }
        syncShutdownRefundUi();
      }
    });
    const shutdownDateToday = $('edit-shutdown-date-today');
    if (shutdownDateToday) {
      shutdownDateToday.addEventListener('click', () => {
        if ($('edit-shutdown-date')) $('edit-shutdown-date').value = todayIsoDateClient();
      });
    }
    const shutdownShotInput = $('edit-shutdown-screenshot');
    if (shutdownShotInput) {
      shutdownShotInput.addEventListener('change', () => {
        const files = Array.from(shutdownShotInput.files || []);
        shutdownShotInput.value = '';
        addPendingShutdownScreenshots('refund', files);
      });
    }
    const shutdownNoRefundShotInput = $('edit-shutdown-norefund-screenshot');
    if (shutdownNoRefundShotInput) {
      shutdownNoRefundShotInput.addEventListener('change', () => {
        const files = Array.from(shutdownNoRefundShotInput.files || []);
        shutdownNoRefundShotInput.value = '';
        addPendingShutdownScreenshots('no_refund', files);
      });
    }
    const shutdownClearBtn = $('edit-shutdown-clear-screenshots');
    if (shutdownClearBtn) {
      shutdownClearBtn.addEventListener('click', () => clearPendingShutdownScreenshots('refund'));
    }
    const shutdownNoRefundClearBtn = $('edit-shutdown-norefund-clear-screenshots');
    if (shutdownNoRefundClearBtn) {
      shutdownNoRefundClearBtn.addEventListener('click', () => clearPendingShutdownScreenshots('no_refund'));
    }
    [
      ['edit-shutdown-screenshot-drop', 'refund'],
      ['edit-shutdown-norefund-screenshot-drop', 'no_refund'],
    ].forEach(([id, kind]) => {
      const drop = $(id);
      if (!drop) return;
      ['dragenter', 'dragover'].forEach((evt) => {
        drop.addEventListener(evt, (e) => {
          e.preventDefault();
          drop.classList.add('is-drop');
        });
      });
      ['dragleave', 'drop'].forEach((evt) => {
        drop.addEventListener(evt, (e) => {
          e.preventDefault();
          drop.classList.remove('is-drop');
        });
      });
      drop.addEventListener('drop', (e) => {
        if (e.dataTransfer && e.dataTransfer.files) addPendingShutdownScreenshots(kind, e.dataTransfer.files);
      });
    });
    $('edit-form').addEventListener('submit', handleEditSubmit);
    $('confirm-delete-btn').addEventListener('click', confirmDelete);

    const openEditTransactions = () => {
      const id = $('edit-id').value;
      if (id) openTransactionsModal(id);
    };
    const editOpenTxBtn = $('edit-open-tx-btn');
    if (editOpenTxBtn) editOpenTxBtn.addEventListener('click', openEditTransactions);
    const editGotoTxBtn = $('edit-goto-tx-btn');
    if (editGotoTxBtn) editGotoTxBtn.addEventListener('click', openEditTransactions);
    const editViewShotBtn = $('edit-view-screenshot-btn');
    if (editViewShotBtn) {
      editViewShotBtn.addEventListener('click', () => {
        const url = editViewShotBtn.dataset.viewScreenshot || state.existingEditScreenshot;
        if (url) openScreenshotModal(url);
      });
    }
    const txForm = $('tx-form');
    if (txForm) {
      txForm.addEventListener('submit', handleTxSubmit);
      txForm.addEventListener('change', (e) => {
        if (e.target && e.target.name === 'txSyncPlanDetail') {
          if ($('tx-sync-plan')) $('tx-sync-plan').value = e.target.value;
          if ($('tx-plan') && currentTxType() === 'Upgrade') $('tx-plan').value = e.target.value;
          return;
        }
        if (e.target && (e.target.name === 'txType' || e.target.id === 'tx-sync-parent')) {
          if (e.target.name === 'txType' && e.target.value === 'Upgrade') {
            const record = state.records.find((r) => r.id === state.txOrderId);
            if (record && !$('tx-plan').value) $('tx-plan').value = record.planDetail || '';
          }
          syncTxFormForType();
        }
      });
      txForm.addEventListener('input', (e) => {
        if (e.target && e.target.id === 'tx-sync-plan-text') {
          if ($('tx-sync-plan')) $('tx-sync-plan').value = e.target.value;
          return;
        }
        if (e.target && (e.target.id === 'tx-amount' || e.target.id === 'tx-notes')) {
          syncTxFormForType();
        }
      });
    }
    const txToday = $('tx-date-today');
    if (txToday) {
      txToday.addEventListener('click', () => {
        $('tx-date').value = getTodayIsoDate();
      });
    }
    const txCancelEditBtn = $('tx-cancel-edit-btn');
    if (txCancelEditBtn) {
      txCancelEditBtn.addEventListener('click', () => {
        exitTxEditMode({ restoreForm: true });
      });
    }
    const txTimeline = $('tx-timeline');
    if (txTimeline) {
      txTimeline.addEventListener('click', (e) => {
        const shotBtn = e.target.closest('[data-view-screenshot]');
        if (shotBtn) {
          openScreenshotModal(shotBtn.dataset.viewScreenshot);
          return;
        }
        const editBtn = e.target.closest('[data-edit-tx]');
        if (editBtn) {
          startEditTransaction(editBtn.dataset.editTx);
          return;
        }
        const delBtn = e.target.closest('[data-delete-tx]');
        if (delBtn) handleDeleteTransaction(delBtn.dataset.deleteTx);
        const appendBtn = e.target.closest('[data-append-tx]');
        if (appendBtn) {
          state.appendTxId = appendBtn.dataset.appendTx;
          $('tx-append-screenshot').click();
        }
        const backfillBtn = e.target.closest('[data-backfill-initial]');
        if (backfillBtn) {
          prepareLegacyInitialBackfill();
        }
      });
    }
  }

  async function forceClearCacheAndReload() {
    showToast('正在清除缓存并拉取最新版...', 'info');
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
    } catch {
      // ignore
    }
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('refresh', String(Date.now()));
    window.location.replace(nextUrl.toString());
  }

  function registerPwaServiceWorker() {
    if (!('serviceWorker' in navigator) || window.location.protocol === 'file:') return;

    let reloading = false;
    const hadController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading || !hadController) return;
      reloading = true;
      window.location.reload();
    });

    let lastSwUpdateCheck = 0;
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((reg) => {
          reg.update().catch(() => {});
          lastSwUpdateCheck = Date.now();

          document.addEventListener('visibilitychange', () => {
            if (
              document.visibilityState === 'visible' &&
              Date.now() - lastSwUpdateCheck > 60000
            ) {
              lastSwUpdateCheck = Date.now();
              reg.update().catch(() => {});
            }
          });
        })
        .catch(() => {});
    });
  }

  bindEvents();
  registerPwaServiceWorker();
  checkSession();
})();
