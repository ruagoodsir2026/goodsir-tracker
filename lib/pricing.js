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
    ['Pro', '—', '—', '—', 'See Pricing tab', 'Live values load from Google Sheets'],
    ['Max', '—', '—', '—', 'See Pricing tab', 'Live values load from Google Sheets'],
    ['Ultra', '—', '—', '—', 'See Pricing tab', 'Live values load from Google Sheets'],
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
  parsePricingSheetValues,
  buildLocalPreviewPricing,
  normalizePricingRows,
};
