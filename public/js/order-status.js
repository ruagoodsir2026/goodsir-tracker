/**
 * Pure helpers for effective payment status, active-ON delta vs yesterday,
 * and DD/MM/YYYY <-> YYYY-MM-DD date input conversion.
 * Works both in the browser (window.GoodSirOrderStatus) and in Node tests (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GoodSirOrderStatus = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const HK_TZ = 'Asia/Hong_Kong';

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function isRealYmd(y, m, d) {
    if (y < 1900 || y > 2199 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  /** Parse DD/MM/YYYY or YYYY-MM-DD into 'YYYY-MM-DD'. Returns '' for '0', blank or invalid. */
  function toIsoDate(value) {
    const s = String(value ?? '').trim();
    if (!s || s === '0') return '';
    let m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
    if (m) {
      const d = Number(m[1]);
      const mo = Number(m[2]);
      const y = Number(m[3]);
      return isRealYmd(y, mo, d) ? `${m[3]}-${m[2]}-${m[1]}` : '';
    }
    m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      return isRealYmd(y, mo, d) ? s : '';
    }
    return '';
  }

  /** Convert a stored sheet date (DD/MM/YYYY, or YYYY-MM-DD) to <input type="date"> value. '0'/blank -> ''. */
  function sheetDateToInputValue(value) {
    return toIsoDate(value);
  }

  /**
   * Convert <input type="date"> value (YYYY-MM-DD) to sheet format DD/MM/YYYY.
   * Blank -> blankFallback (default '0', which backend validation accepts for pending dates).
   * Already DD/MM/YYYY values pass through unchanged.
   */
  function inputValueToSheetDate(value, blankFallback = '0') {
    const s = String(value ?? '').trim();
    if (!s) return blankFallback;
    const iso = toIsoDate(s);
    if (!iso) return s;
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  /** Today's calendar date in Asia/Hong_Kong as 'YYYY-MM-DD'. */
  function todayYmdHK(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: HK_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = (t) => parts.find((p) => p.type === t).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  }

  /** Shift a 'YYYY-MM-DD' by n days. */
  function shiftYmd(ymd, n) {
    const [y, m, d] = String(ymd).split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + n));
    return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  }

  /**
   * Calendar date (Asia/Hong_Kong) of a createdAt / updatedAt timestamp.
   * Accepts ISO strings (with zone), 'DD/MM/YYYY[ HH:MM[:SS]]', 'YYYY-MM-DD[ HH:MM[:SS]]'.
   * Zone-less date-times are treated as already Hong Kong local.
   */
  function timestampToHkYmd(value) {
    const s = String(value ?? '').trim();
    if (!s) return '';
    let m = /^(\d{2})\/(\d{2})\/(\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (m) {
      const iso = toIsoDate(`${m[1]}/${m[2]}/${m[3]}`);
      return iso;
    }
    m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (m) return toIsoDate(s);
    m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(s);
    if (m) return toIsoDate(`${m[1]}-${m[2]}-${m[3]}`);
    const dt = new Date(s);
    if (Number.isNaN(dt.getTime())) return '';
    return todayYmdHK(dt);
  }

  function isOn(record) {
    return String((record && record.accountStatus) || '').trim().toUpperCase() === 'ON';
  }

  function isOff(record) {
    return String((record && record.accountStatus) || '').trim().toUpperCase() === 'OFF';
  }

  /** ON order whose valid next renewal date is strictly before today. */
  function isOrderOverdueUnpaid(record, todayYmd) {
    if (!record || !isOn(record)) return false;
    const renewal = toIsoDate(record.nextRenewalDate);
    if (!renewal) return false;
    const today = toIsoDate(todayYmd) || todayYmdHK();
    return renewal < today;
  }

  /** '否' (未支付) if stored paid is not '是' or the order is overdue unpaid; otherwise '是'. */
  function getEffectivePaidStatus(record, todayYmd) {
    if (!record) return '否';
    if (String(record.paid || '').trim() !== '是') return '否';
    return isOrderOverdueUnpaid(record, todayYmd) ? '否' : '是';
  }

  function countActiveOn(records) {
    return (records || []).filter(isOn).length;
  }

  /**
   * Delta of active ON orders vs yesterday.
   * snapshots: { [ymd]: onCount } recorded at the end of each day the app was open.
   * Uses snapshots[yesterday] when present, otherwise estimates from createdAt/updatedAt.
   */
  function computeActiveOnDelta(records, todayYmd, snapshots) {
    const list = Array.isArray(records) ? records : [];
    const today = toIsoDate(todayYmd) || todayYmdHK();
    const yesterday = shiftYmd(today, -1);
    const currentOn = countActiveOn(list);

    const snap = snapshots && typeof snapshots === 'object' ? snapshots[yesterday] : undefined;
    const snapNum = typeof snap === 'number' ? snap : snap && typeof snap === 'object' ? Number(snap.onCount) : NaN;
    let yesterdayOn;
    let source;
    if (Number.isFinite(snapNum)) {
      yesterdayOn = snapNum;
      source = 'snapshot';
    } else {
      let est = currentOn;
      for (const r of list) {
        const created = timestampToHkYmd(r && r.createdAt);
        const updated = timestampToHkYmd(r && r.updatedAt);
        if (created === today) {
          // Created today: did not exist yesterday.
          if (isOn(r)) est -= 1;
          continue;
        }
        if (isOff(r) && updated === today && created && created < today) {
          // Turned OFF today (best effort): was ON at end of yesterday.
          est += 1;
        }
      }
      yesterdayOn = Math.max(0, est);
      source = 'estimate';
    }
    const delta = currentOn - yesterdayOn;
    const label = delta > 0 ? `较昨日 +${delta}` : delta < 0 ? `较昨日 ${delta}` : '较昨日 持平';
    return { currentOn, yesterdayOn, delta, source, label };
  }

  return {
    toIsoDate,
    sheetDateToInputValue,
    inputValueToSheetDate,
    todayYmdHK,
    shiftYmd,
    timestampToHkYmd,
    isOrderOverdueUnpaid,
    getEffectivePaidStatus,
    countActiveOn,
    computeActiveOnDelta,
  };
});
