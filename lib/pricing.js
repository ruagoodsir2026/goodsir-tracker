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

const DEFAULT_PLAN_COMMISSIONS = {
  Pro: 30,
  Max: 100,
  Ultra: 150,
};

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

function cloneDefaultPlanCatalog() {
  const catalog = {};
  for (const [planName, commission] of Object.entries(DEFAULT_PLAN_COMMISSIONS)) {
    catalog[planName] = {
      commission,
      prices: { ...(DEFAULT_PLAN_OFFICIAL_PRICES[planName] || {}) },
    };
  }
  return catalog;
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
      const planName = String((row && row[planIdx]) || '').trim();
      if (!planName) continue;
      if (!catalog[planName]) catalog[planName] = { commission: null, prices: {} };
      if (commissionIdx >= 0) {
        const commission = parsePricingMoney(row && row[commissionIdx]);
        if (commission !== null) catalog[planName].commission = commission;
      }
      if (noWarrantyIdx >= 0) {
        const noPrice = parsePricingMoney(row && row[noWarrantyIdx]);
        if (noPrice !== null) catalog[planName].prices.No = noPrice;
      }
      if (yesWarrantyIdx >= 0) {
        const yesPrice = parsePricingMoney(row && row[yesWarrantyIdx]);
        if (yesPrice !== null) catalog[planName].prices.Yes = yesPrice;
      }
    }
  }
  return catalog;
}

function extractPlanCommissions(pricing) {
  const catalog = extractPlanCatalog(pricing);
  const commissions = {};
  for (const [planName, entry] of Object.entries(catalog)) {
    if (entry && entry.commission !== null && entry.commission !== undefined) {
      commissions[planName] = entry.commission;
    }
  }
  return commissions;
}

function lookupOfficialCompanyNet(pricing, planDetail, warrantyTier) {
  const catalog = extractPlanCatalog(pricing);
  const entry = catalog[String(planDetail || '').trim()];
  if (!entry) return null;
  const tier = warrantyTier === 'Yes' ? 'Yes' : warrantyTier === 'No' ? 'No' : '';
  if (!tier) return null;
  const officialPrice = entry.prices ? entry.prices[tier] : null;
  const commission = entry.commission;
  if (officialPrice === null || officialPrice === undefined) return null;
  if (commission === null || commission === undefined) return null;
  const companyReceivedAmount = Math.max(0, Math.round((officialPrice - commission) * 100) / 100);
  return {
    planDetail: String(planDetail || '').trim(),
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

module.exports = {
  PRICING_SHEET_NAME,
  DEFAULT_PLAN_COMMISSIONS,
  DEFAULT_PLAN_OFFICIAL_PRICES,
  parsePricingSheetValues,
  buildLocalPreviewPricing,
  normalizePricingRows,
  parsePricingMoney,
  extractPlanCommissions,
  extractPlanCatalog,
  lookupOfficialCompanyNet,
};
