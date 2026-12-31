/**
 * Screenshot preview helpers (shared by the Node backend and unit tests).
 * The browser copy lives in public/js/app.js and is kept in sync by tests.
 *
 * Payment screenshots uploaded by Apps Script are stored PRIVATE in Drive
 * (file.setSharing(PRIVATE, NONE)), so a browser <img> on GitHub Pages cannot
 * load drive.google.com/file/d/<ID>/view (an HTML page) nor the thumbnail /
 * uc endpoints (they require the owner's Google session). The reliable path is
 * an authenticated backend action that returns the bytes as a data URL.
 */

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,}$/;

function extractDriveFileId(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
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
  if (pathMatch && DRIVE_ID_RE.test(pathMatch[1])) return pathMatch[1];
  const queryId = parsed.searchParams.get('id');
  if (queryId && DRIVE_ID_RE.test(queryId)) return queryId;
  return '';
}

function isDriveScreenshotUrl(url) {
  return Boolean(extractDriveFileId(url));
}

/** Public/direct fallbacks, only useful when a Drive file is shared publicly. */
function drivePreviewFallbackUrls(fileId) {
  const id = String(fileId || '').trim();
  if (!DRIVE_ID_RE.test(id)) return [];
  return [
    `https://drive.google.com/thumbnail?id=${id}&sz=w1600`,
    `https://lh3.googleusercontent.com/d/${id}`,
  ];
}

/** Link for "在新窗口打开原图": always the original Drive viewer page for Drive files. */
function screenshotOriginalHref(url) {
  const raw = String(url || '').trim();
  const id = extractDriveFileId(raw);
  if (id) return `https://drive.google.com/file/d/${id}/view`;
  return raw;
}

function isValidDriveFileId(id) {
  return DRIVE_ID_RE.test(String(id || '').trim());
}

module.exports = {
  extractDriveFileId,
  isDriveScreenshotUrl,
  drivePreviewFallbackUrls,
  screenshotOriginalHref,
  isValidDriveFileId,
};
