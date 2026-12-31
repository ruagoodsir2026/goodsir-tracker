/**
 * Parse the sales-facing Pricing tab from GoodSir Tracker.
 * Prices are never hardcoded here for production: callers pass live sheet values.
 * Local preview rows exist only so the Node server can render the Pricing UI offline.
 */

const PRICING_SHEET_NAME = 'Pricing';

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    const dd = String(value.getDate()).padStart(2, '0');
    const mm = String(value.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${value.getFullYear()}`;
  }
  return String(value).replace(/^\s+|\s+$/g, '');
}

function filledCount(row) {
  let count = 0;
  for (let i = 0; i < row.length; i++) {
    if (cellText(row[i])) count += 1;
  }
  return count;
}

function rowIsEmpty(row) {
  return filledCount(row) === 0;
}

function trimTrailingEmptyCells(row) {
  const next = row.map(cellText);
  while (next.length && !next[next.length - 1]) next.pop();
  return next;
}

function normalizePricingRows(values) {
  const source = Array.isArray(values) ? values : [];
  const rows = source.map((row) => (Array.isArray(row) ? row.map(cellText) : [cellText(row)]));
  while (rows.length && rowIsEmpty(rows[rows.length - 1])) rows.pop();

  let maxCol = 0;
  for (let i = 0; i < rows.length; i++) {
    const trimmed = trimTrailingEmptyCells(rows[i]);
    if (trimmed.length > maxCol) maxCol = trimmed.length;
  }
  return rows.map((row) => {
    const next = row.slice(0, maxCol);
    while (next.length < maxCol) next.push('');
    return next;
  });
}

function joinNonEmpty(row) {
  return (row || []).map(cellText).filter(Boolean).join(' · ');
}

function looksLikeSectionTitle(row) {
  const first = cellText(row && row[0]);
  if (!first) return false;
  if (filledCount(row) === 1) return true;
  return /^\d+[\.、．]/.test(first) && filledCount(row) <= 2;
}

function looksLikeTableHeader(row) {
  return filledCount(row) >= 3 && !looksLikeSectionTitle(row);
}

function looksLikeTermsRow(row) {
  const filled = filledCount(row);
  return filled >= 1 && filled <= 2 && !looksLikeSectionTitle(row);
}

function padRowToHeaders(row, headers) {
  const width = Math.max(headers.length, trimTrailingEmptyCells(row).length);
  const next = [];
  for (let i = 0; i < width; i++) next.push(cellText(row[i]));
  return next;
}

function parsePricingSheetValues(values) {
  const rows = normalizePricingRows(values);
  let cursor = 0;
  while (cursor < rows.length && rowIsEmpty(rows[cursor])) cursor += 1;

  const title = cursor < rows.length ? joinNonEmpty(rows[cursor]) : '';
  if (title) cursor += 1;
  while (cursor < rows.length && rowIsEmpty(rows[cursor])) cursor += 1;

  let subtitle = '';
  if (cursor < rows.length) {
    const candidate = joinNonEmpty(rows[cursor]);
    const numberedSection = /^\d+[\.、．]/.test(cellText(rows[cursor][0]));
    if (candidate && !numberedSection && !looksLikeTableHeader(rows[cursor])) {
      subtitle = candidate;
      cursor += 1;
    }
  }

  const sections = [];
  let current = null;

  function startSection(sectionTitle) {
    current = {
      title: sectionTitle || '',
      kind: 'unknown',
      headers: [],
      rows: [],
      terms: [],
    };
    sections.push(current);
  }

  for (; cursor < rows.length; cursor++) {
    const row = rows[cursor];
    if (rowIsEmpty(row)) continue;

    if (looksLikeSectionTitle(row)) {
      startSection(joinNonEmpty(row));
      continue;
    }

    if (!current) startSection('');

    if (current.kind !== 'terms' && current.headers.length === 0 && looksLikeTableHeader(row)) {
      current.kind = 'table';
      current.headers = trimTrailingEmptyCells(row);
      continue;
    }

    if (current.kind === 'table' || current.headers.length > 0) {
      current.kind = 'table';
      current.rows.push(padRowToHeaders(row, current.headers));
      continue;
    }

    if (looksLikeTermsRow(row) || current.kind === 'terms') {
      current.kind = 'terms';
      current.terms.push({
        term: cellText(row[0]),
        details: joinNonEmpty(row.slice(1)) || cellText(row[1]),
      });
      continue;
    }

    current.kind = 'table';
    current.headers = trimTrailingEmptyCells(row);
  }

  return {
    title,
    subtitle,
    sections: sections.filter(
      (section) => section.title || section.headers.length || section.rows.length || section.terms.length
    ),
    rows,
  };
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

/**
 * Look up the official company net (official price - commission) by the composite
 * key (provider / 购买方案, planDetail / 具体计划, warrantyTier).
 * Returns null when the provider/plan has no price, so callers can clear stale values.
 */
function lookupOfficialCompanyNet(pricing, provider, planDetail, warrantyTier) {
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

function buildLocalPreviewPricing() {
  const rows = [
    ['GoodSir Official Sales Pricing (Local Preview)'],
    ['Currency: CNY (¥) | 本地预览：连接 Google Sheet 后将显示 Pricing 标签页的实时官方定价'],
    [''],
    ['1. Claude Monthly Subscriptions (CNY)'],
    [
      'Plan',
      'No Warranty (CNY)',
      '10-Day 50% Warranty (CNY)',
      'Sales Commission (CNY)',
      'Refund Policy',
      'Notes',
    ],
    ['Pro', '249', '379', '30', 'See Pricing tab', 'Live values load from Google Sheets'],
    ['Max', '1199', '1899', '100', 'See Pricing tab', 'Live values load from Google Sheets'],
    ['Ultra', '2299', '3999', '150', 'See Pricing tab', 'Live values load from Google Sheets'],
    [''],
    ['2. Ultra Dedicated Philippines Mac mini Hosting (Min 6 Months)'],
    [
      'Machine Tier',
      'Spec',
      'Refundable Deposit (CNY)',
      'Monthly Hosting Fee (CNY)',
      'Total w/ Ultra (CNY)',
      'Min Term',
      'Early Exit Fee (<6m)',
    ],
    ['—', '—', '—', '—', '—', '6 months', 'See Pricing tab'],
    [''],
    ['3. Dedicated Mac mini Rental Terms'],
    ['Minimum term', 'See the live Pricing tab after Apps Script is connected.'],
    ['Deposit', 'Refundable deposit amounts are maintained on the Pricing tab.'],
  ];

  return {
    ok: true,
    source: 'local-preview',
    sheetName: PRICING_SHEET_NAME,
    fetchedAt: new Date().toISOString(),
    ...parsePricingSheetValues(rows),
  };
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

function roundMoneyValue(value) {
  return Math.round(value * 100) / 100;
}

function positiveMoneyOrNull(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Company net (公司实收) for a new paid order.
 *  - takeCommission === false: company keeps the customer selling price S (or official price P if S is blank).
 *  - takeCommission === true: floor = P - C. If 0 < S < P and (P - S) > C, assume no commission -> S;
 *    otherwise P - C. For S > 0 this is min(S, P - C).
 * Returns { amount, reason } where amount is null when it cannot be computed.
 * reasons: no-commission-selling | no-commission-official | discount-exceeds-commission |
 *          official-minus-commission | unpriced
 */
function computeCompanyNet({ officialPrice, commission, sellingPrice, takeCommission } = {}) {
  const P = positiveMoneyOrNull(officialPrice);
  const cRaw = commission === null || commission === undefined || String(commission).trim() === '' ? null : Number(commission);
  const C = cRaw !== null && Number.isFinite(cRaw) && cRaw >= 0 ? cRaw : null;
  const S = positiveMoneyOrNull(sellingPrice);
  const takes = takeCommission !== false;

  if (!takes) {
    if (S !== null) return { amount: roundMoneyValue(S), reason: 'no-commission-selling' };
    if (P !== null) return { amount: roundMoneyValue(P), reason: 'no-commission-official' };
    return { amount: null, reason: 'unpriced' };
  }
  if (P === null || C === null) return { amount: null, reason: 'unpriced' };
  const floor = Math.max(0, roundMoneyValue(P - C));
  if (S !== null && S < P && P - S > C + 1e-9) {
    return { amount: roundMoneyValue(S), reason: 'discount-exceeds-commission' };
  }
  return { amount: floor, reason: 'official-minus-commission' };
}

module.exports = {
  PRICING_SHEET_NAME,
  DEFAULT_PLAN_COMMISSIONS,
  DEFAULT_PLAN_OFFICIAL_PRICES,
  DEFAULT_PROVIDER_PLAN_PRICES,
  PRICING_PROVIDERS,
  splitPricingPlanLabel,
  parsePricingSheetValues,
  buildLocalPreviewPricing,
  normalizePricingRows,
  parsePricingMoney,
  extractPlanCommissions,
  extractPlanCatalog,
  lookupOfficialCompanyNet,
  FOUNDER_SALESPEOPLE,
  isFounderSalesperson,
  defaultTakeCommission,
  computeCompanyNet,
};
