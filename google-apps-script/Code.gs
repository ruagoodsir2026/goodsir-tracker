/**
 * GoodSir Tracker — Google Apps Script Serverless Backend (v22 · Sync order price and validate synced plan from transactions)
 *
 * 零硬编码密码、零硬编码密钥！
 * 所有敏感配置均保存在 Apps Script 的「项目设置 → 脚本属性（Script Properties）」中：
 *   - ADMIN_ACCOUNTS（必填）：格式 `账号1:强密码1,账号2:强密码2,账号3:强密码3,账号4:强密码4`
 *   - TOKEN_SECRET（自动生成）：首次运行时自动生成随机 64 位密钥并写入脚本属性，无需手动填写
 *   - API_SECRET（可选）：仅本地 Node.js 服务端直连时需要
 *   - SCREENSHOT_FOLDER_ID（可选）：收款截图保存的 Google Drive 根文件夹 ID；未配置时自动创建/复用「GoodSir Payment Screenshots」
 *     截图按「交付号邮箱 / YYYY-MM[-类型][-购买方案Provider][-计划]_订单或流水ID_时间戳_随机后缀」扁平保存；交付号邮箱为空时回退到 unassigned/<orderId>/
 *     更新订单时保留历史月份文件与既有 Drive 链接，不迁移旧的「买家邮箱 / 方案」目录
 *
 * 部署清单 oauthScopes（见 google-apps-script/appsscript.json）必须同时包含：
 *   - https://www.googleapis.com/auth/spreadsheets
 *   - https://www.googleapis.com/auth/drive
 * 缺少 Drive 范围时，收款/退款截图上传会因权限不足失败。
 *
 * 安全特性：
 * 1. Fail-Closed：未配置 ADMIN_ACCOUNTS 时拒绝任何登录，绝不回退默认弱密码
 * 2. 登录防爆破限流：同一账号连续输错 5 次密码，自动锁定 10 分钟
 * 3. 动态新增管理员密码至少 8 位，使用 1000 轮加盐 SHA-256 哈希存储
 * 4. LockService.getScriptLock() 服务端排队锁 + 乐观锁 409 冲突检测
 * 5. GoodSirRecords 仅读写 A:S 与 AA:AB；T:Z 为线上公式/自动化列，绝不写入、覆盖或清空
 * 6. Transactions 独立流水表记录 Initial / Upgrade / Renewal / Refund，金额一律存正数，退款由 Type 决定扣减
 */

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCK_SECONDS = 600; // 10 minutes
const HASH_ITERATIONS = 1000;

const RECORDS_SHEET_NAME = 'GoodSirRecords';
const ADMINS_SHEET_NAME = 'GoodSirAdmins';
const PRICING_SHEET_NAME = 'Pricing';
const TRANSACTIONS_SHEET_NAME = 'Transactions';

const PLAN_OPTIONS_MAP = {
  Claude: ['Pro', 'Max', 'Ultra'],
  Gemini: ['Pro', 'Ultra 5X', 'Ultra 20X'],
  ChatGPT: ['Plus', 'Pro 100', 'Pro 200', 'Pro 500'],
  Grok: ['Premium', 'Super', 'Ultra'],
  TBD: [],
};

const ALLOWED_PLANS = ['Claude', 'Gemini', 'ChatGPT', 'Grok', 'TBD'];
const ALLOWED_YES_NO = ['是', '否'];
const ALLOWED_ACCOUNT_STATUS = ['ON', 'OFF'];
const ALLOWED_WARRANTY_TIER = ['Yes', 'No'];
const SCREENSHOT_FOLDER_NAME = 'GoodSir Payment Screenshots';
const MAX_SCREENSHOT_BYTES = 2.5 * 1024 * 1024;
const CORE_COLUMN_COUNT = 19;
const EXTRA_COLUMN_START = 27;

const RECORD_HEADERS = [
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

const EXTRA_HEADERS = ['Warranty Tier', 'Payment Screenshot'];

const ADMIN_HEADERS = ['用户名', '密码哈希', '添加人', '创建时间'];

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
const ACCOUNT_ID_COLUMN = 20;

// ==================== 私有脚本属性读取（绝不写在代码里） ====================

function getScriptProps() {
  return PropertiesService.getScriptProperties();
}

function getTokenSecret() {
  const props = getScriptProps();
  let secret = String(props.getProperty('TOKEN_SECRET') || '').trim();
  if (!secret) {
    // 首次运行自动生成强随机密钥并持久化到 Google 私有脚本属性中
    secret = sha256Hex(Utilities.getUuid() + ':' + Utilities.getUuid() + ':' + Date.now());
    props.setProperty('TOKEN_SECRET', secret);
  }
  return secret;
}

function getApiSecret() {
  return String(getScriptProps().getProperty('API_SECRET') || '').trim();
}

function getScreenshotFolderId() {
  return String(getScriptProps().getProperty('SCREENSHOT_FOLDER_ID') || '').trim();
}

function getConfiguredAdmins() {
  const raw = String(getScriptProps().getProperty('ADMIN_ACCOUNTS') || '').trim();
  if (!raw) return [];
  const entries = raw.split(/[,;\r\n]+/);
  const list = [];
  const seen = {};
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i].trim();
    if (!item) continue;
    const colonIdx = item.indexOf(':');
    if (colonIdx <= 0) continue;
    const username = item.slice(0, colonIdx).trim();
    const password = item.slice(colonIdx + 1).trim();
    if (!username || !password) continue;
    const key = username.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    list.push({ username: username, password: password });
  }
  return list;
}

// ==================== HTTP 入口 ====================

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'GoodSir Tracker Apps Script v14',
    configured: getConfiguredAdmins().length > 0,
    message: '服务正常运行中，请通过 GoodSir Tracker 打开。',
  });
}

function doPost(e) {
  try {
    const raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const req = JSON.parse(raw);
    const action = String(req.action || '');

    // --- 公开接口：管理员登录（带防爆破限流） ---
    if (action === 'login') {
      return handleLogin(req.username, req.password);
    }

    // --- 鉴权校验（支持前端签名 Token 或本地 Node 服务端 API_SECRET） ---
    const serverApiSecret = getApiSecret();
    const isServerSecretValid =
      Boolean(serverApiSecret) && String(req.secret || '') === serverApiSecret;

    let actor = '';
    if (isServerSecretValid) {
      actor = String(req.actor || 'server');
    } else {
      const session = verifyToken(req.token);
      if (action === 'me') {
        if (!session) return jsonResponse({ ok: true, authenticated: false });
        return jsonResponse({
          ok: true,
          authenticated: true,
          user: { username: session.username },
          storage: getStorageMeta(),
        });
      }
      if (!session) {
        return jsonResponse({
          ok: false,
          status: 401,
          message: '请先登录管理员账号。',
        });
      }
      actor = session.username;
    }

    if (action === 'me') {
      return jsonResponse({
        ok: true,
        authenticated: true,
        user: { username: actor },
        storage: getStorageMeta(),
      });
    }

    if (action === 'ping') {
      ensureRecordsSheet();
      ensureTransactionsSheet();
      return jsonResponse({ ok: true, sheetName: RECORDS_SHEET_NAME, storage: getStorageMeta() });
    }

    if (action === 'listRecords') {
      return jsonResponse({
        ok: true,
        records: listRecords(),
        storage: getStorageMeta(),
        serverTime: new Date().toISOString(),
      });
    }

    if (action === 'listAdmins') {
      return jsonResponse({
        ok: true,
        admins: isServerSecretValid ? listDynamicAdminsRaw() : getPublicAdminsList(),
        currentUser: actor,
      });
    }

    if (action === 'getPricing') {
      return jsonResponse(readPricingSheet());
    }

    if (action === 'getTransactions') {
      return jsonResponse(getTransactionsPayload(req.orderId || ''));
    }

    if (action === 'getScreenshotData') {
      return jsonResponse(getScreenshotData(req.fileId || req.url || ''));
    }

    // --- 所有写入/修改/删除操作全部进入 Google 服务端排队锁 ---
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      if (action === 'createRecord') {
        if (isServerSecretValid && req.record) {
          const prepared = attachPaymentScreenshot(req.record, '');
          if (!prepared.ok) {
            return jsonResponse({
              ok: false,
              status: 400,
              message: prepared.message,
            });
          }
          if (isPaidScreenshotMissing(prepared.record.paid, prepared.record.paymentScreenshot, '')) {
            return jsonResponse({
              ok: false,
              status: 400,
              message: '已支付订单必须上传收款截图',
              errors: { paymentScreenshot: '已支付订单必须上传收款截图' },
            });
          }
          const refundOffset = parseRefundOffset(req.record || req);
          if (refundOffset) {
            const offsetCheck = validateRefundOffsetForCreate(prepared.record, refundOffset);
            if (!offsetCheck.ok) {
              return jsonResponse({
                ok: false,
                status: 400,
                message: offsetCheck.message,
                errors: offsetCheck.errors,
              });
            }
          }
          const created = createRecordRow(prepared.record);
          const logged = maybeLogInitialTransaction(created, actor, refundOffset);
          if (logged && logged.ok === false) {
            return jsonResponse(logged);
          }
          return jsonResponse({ ok: true, record: created });
        }
        const validated = validateRecordInput(req.data || req);
        if (!validated.ok) {
          return jsonResponse({
            ok: false,
            status: 400,
            message: validated.message,
            errors: validated.errors,
          });
        }
        const now = new Date().toISOString();
        const recordId = generateRecordId();
        const screenshot = resolvePaymentScreenshot(
          {
            deliveryEmail: validated.data.deliveryEmail,
            paymentScreenshot: validated.data.paymentScreenshot,
            paymentScreenshotData: validated.data.paymentScreenshotData,
            paymentScreenshotMime: validated.data.paymentScreenshotMime,
            startDate: validated.data.startDate,
            plan: validated.data.plan,
            planDetail: validated.data.planDetail,
            id: recordId,
            orderId: recordId,
          },
          '',
          recordId
        );
        if (!screenshot.ok) {
          return jsonResponse({
            ok: false,
            status: 400,
            message: screenshot.message,
            errors: { paymentScreenshot: screenshot.message },
          });
        }
        if (isPaidScreenshotMissing(validated.data.paid, screenshot.url, '')) {
          return jsonResponse({
            ok: false,
            status: 400,
            message: '已支付订单必须上传收款截图',
            errors: { paymentScreenshot: '已支付订单必须上传收款截图' },
          });
        }
        const record = {
          id: recordId,
          name: validated.data.name,
          email: validated.data.email,
          wechat: validated.data.wechat,
          telegram: validated.data.telegram,
          phone: validated.data.phone,
          plan: validated.data.plan,
          planDetail: validated.data.planDetail,
          price: validated.data.price,
          currency: validated.data.currency,
          paid: validated.data.paid,
          delivered: validated.data.delivered,
          deliveryEmail: validated.data.deliveryEmail,
          accountStatus: validated.data.accountStatus,
          startDate: validated.data.startDate,
          nextRenewalDate: validated.data.nextRenewalDate,
          warrantyTier: validated.data.warrantyTier,
          paymentScreenshot: screenshot.url,
          createdAt: now,
          updatedAt: now,
          updatedBy: actor,
        };
        if (
          validated.data.companyReceivedAmount !== undefined &&
          validated.data.companyReceivedAmount !== null &&
          validated.data.companyReceivedAmount !== ''
        ) {
          record.companyReceivedAmount = validated.data.companyReceivedAmount;
        }
        const refundOffset = parseRefundOffset(req.data || req);
        if (refundOffset) {
          const offsetCheck = validateRefundOffsetForCreate(record, refundOffset);
          if (!offsetCheck.ok) {
            return jsonResponse({
              ok: false,
              status: 400,
              message: offsetCheck.message,
              errors: offsetCheck.errors,
            });
          }
        }
        createRecordRow(record);
        const logged = maybeLogInitialTransaction(record, actor, refundOffset);
        if (logged && logged.ok === false) {
          return jsonResponse(logged);
        }
        return jsonResponse({
          ok: true,
          record: record,
          message: '已登记「' + record.name + '」',
        });
      }

      if (action === 'updateRecord') {
        const payload = req.data || req;
        const existingRecord = findRecordById(req.id);
        const validated = validateRecordInput(payload, {
          existingPaymentScreenshot: existingRecord ? existingRecord.paymentScreenshot || '' : '',
          requirePaymentScreenshot: false,
        });
        if (!validated.ok) {
          return jsonResponse({
            ok: false,
            status: 400,
            message: validated.message,
            errors: validated.errors,
          });
        }
        const updateActor = isServerSecretValid ? String(req.actor || '') : actor;
        const shutdownPrep = prepareShutdownRefundOrReject(existingRecord, validated.data, payload);
        if (!shutdownPrep.ok) {
          return jsonResponse({
            ok: false,
            status: 400,
            message: shutdownPrep.message,
            errors: shutdownPrep.errors,
          });
        }
        const result = updateRecord(
          req.id,
          validated.data,
          req.expectedUpdatedAt || null,
          updateActor
        );
        if (result && result.ok && result.record) {
          if (shutdownPrep.required && shutdownPrep.data) {
            const logged = addTransaction(
              buildShutdownRefundTransactionPayload(result.record, shutdownPrep.data),
              updateActor
            );
            if (!logged || logged.ok === false) {
              restoreRecordAfterFailedShutdown(existingRecord, updateActor);
              return jsonResponse({
                ok: false,
                status: (logged && logged.status) || 500,
                message:
                  (logged && logged.message) || '关停退款流水写入失败，已回滚账号状态',
                errors: logged && logged.errors,
              });
            }
          }
          maybeLogInitialTransaction(result.record, updateActor);
        }
        return jsonResponse(result);
      }

      if (action === 'addTransaction') {
        return jsonResponse(addTransaction(req.data || req, actor));
      }

      if (action === 'updateTransaction') {
        return jsonResponse(updateTransactionRow(req.id, req.data || req, actor));
      }

      if (action === 'deleteTransaction') {
        const deleted = deleteTransactionRow(req.id);
        if (!deleted) {
          return jsonResponse({ ok: false, status: 404, message: '未找到该条流水。' });
        }
        return jsonResponse({ ok: true, deleted: true, id: req.id, message: '已删除该条流水' });
      }

      if (action === 'deleteRecord') {
        const deleted = deleteRecord(req.id);
        if (!deleted && !isServerSecretValid) {
          return jsonResponse({ ok: false, status: 404, message: '未找到该条记录。' });
        }
        return jsonResponse({ ok: true, deleted: deleted, message: '已删除该条记录' });
      }

      if (action === 'addAdmin') {
        if (isServerSecretValid && req.admin) {
          return jsonResponse(addAdminRaw(req.admin));
        }
        return jsonResponse(handleAddDynamicAdmin(req.username, req.password, actor));
      }

      if (action === 'removeAdmin') {
        if (!isServerSecretValid) {
          const target = String(req.username || '').trim();
          if (target.toLowerCase() === actor.toLowerCase()) {
            return jsonResponse({
              ok: false,
              status: 400,
              message: '不能删除当前正在登录的管理员账号',
            });
          }
          if (hasConfiguredAdmin(target)) {
            return jsonResponse({
              ok: false,
              status: 400,
              message: '该账号来自脚本属性 ADMIN_ACCOUNTS，如需修改请到 Apps Script「项目设置 → 脚本属性」编辑',
            });
          }
        }
        const removed = removeAdmin(req.username);
        if (!removed && !isServerSecretValid) {
          return jsonResponse({ ok: false, status: 404, message: '未找到该管理员账号' });
        }
        return jsonResponse({
          ok: true,
          removed: removed,
          message: '已移除管理员「' + req.username + '」',
        });
      }

      return jsonResponse({ ok: false, status: 400, message: '未知操作: ' + action });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonResponse({
      ok: false,
      status: 500,
      message: 'Apps Script 执行出错: ' + (err && err.message ? err.message : String(err)),
    });
  }
}

function getStorageMeta() {
  return {
    mode: 'sheets',
    label: '已连接 Google Sheets（直连安全模式）',
    connected: true,
    sheetName: RECORDS_SHEET_NAME,
    sheetIdPreview: 'Google Drive Apps Script',
    storagePath: null,
    concurrencyProtection: 'Google 服务端 LockService 锁 + 409 冲突检测 + 登录防爆破已启用',
    message: '手机 App 直连你的私人 Google Sheet，密码与密钥仅存于 Google 脚本属性中。',
  };
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

// ==================== 鉴权、防爆破限流与密码哈希 ====================

function bytesToHex(bytes) {
  return bytes
    .map(function (b) {
      return ('0' + (b & 0xff).toString(16)).slice(-2);
    })
    .join('');
}

function sha256Hex(str) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    str,
    Utilities.Charset.UTF_8
  );
  return bytesToHex(bytes);
}

function iteratedSha256Hex(salt, password, rounds) {
  let acc = sha256Hex(salt + ':' + String(password));
  for (let i = 1; i < rounds; i++) {
    acc = sha256Hex(acc + ':' + salt);
  }
  return acc;
}

function hashDynamicPassword(password) {
  const salt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  const digest = iteratedSha256Hex(salt, password, HASH_ITERATIONS);
  return 'sha256i:' + HASH_ITERATIONS + ':' + salt + ':' + digest;
}

function verifyDynamicPassword(password, storedHash) {
  if (!storedHash) return false;
  const parts = String(storedHash).split(':');
  // 新版多轮加盐哈希
  if (parts.length === 4 && parts[0] === 'sha256i') {
    const rounds = Number(parts[1]) || HASH_ITERATIONS;
    const salt = parts[2];
    const expected = parts[3];
    return iteratedSha256Hex(salt, password, rounds) === expected;
  }
  // 兼容旧版单轮哈希
  if (parts.length === 3 && parts[0] === 'sha256') {
    const salt = parts[1];
    const expected = parts[2];
    return sha256Hex(salt + ':' + String(password)) === expected;
  }
  return false;
}

function hasConfiguredAdmin(username) {
  const target = String(username || '').trim().toLowerCase();
  const list = getConfiguredAdmins();
  for (let i = 0; i < list.length; i++) {
    if (list[i].username.toLowerCase() === target) return true;
  }
  return false;
}

function signToken(username) {
  const payload = {
    u: username,
    iat: Date.now(),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const encoded = Utilities.base64EncodeWebSafe(JSON.stringify(payload)).replace(/=+$/, '');
  const sigBytes = Utilities.computeHmacSha256Signature(encoded, getTokenSecret());
  const sig = Utilities.base64EncodeWebSafe(sigBytes).replace(/=+$/, '');
  return encoded + '.' + sig;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const encoded = parts[0];
  const sig = parts[1];
  const expectedSigBytes = Utilities.computeHmacSha256Signature(encoded, getTokenSecret());
  const expectedSig = Utilities.base64EncodeWebSafe(expectedSigBytes).replace(/=+$/, '');
  if (sig !== expectedSig) return null;

  try {
    const jsonStr = Utilities.newBlob(Utilities.base64DecodeWebSafe(encoded)).getDataAsString();
    const payload = JSON.parse(jsonStr);
    if (!payload || !payload.u || typeof payload.exp !== 'number' || Date.now() > payload.exp) {
      return null;
    }
    const username = String(payload.u).trim();
    if (hasConfiguredAdmin(username)) return { username: username };
    const dyn = listDynamicAdminsRaw();
    for (let i = 0; i < dyn.length; i++) {
      if (dyn[i].username.toLowerCase() === username.toLowerCase()) {
        return { username: dyn[i].username };
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}

function getFailureCacheKey(username) {
  return 'login_fail_' + sha256Hex(String(username || '').trim().toLowerCase()).slice(0, 24);
}

function recordLoginFailure(username) {
  const cache = CacheService.getScriptCache();
  const key = getFailureCacheKey(username);
  const count = Number(cache.get(key) || '0') + 1;
  cache.put(key, String(count), LOGIN_LOCK_SECONDS);
  return count;
}

function clearLoginFailures(username) {
  const cache = CacheService.getScriptCache();
  cache.remove(getFailureCacheKey(username));
}

function isAccountLocked(username) {
  const cache = CacheService.getScriptCache();
  const count = Number(cache.get(getFailureCacheKey(username)) || '0');
  return count >= MAX_LOGIN_FAILURES;
}

function handleLogin(username, password) {
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  if (!cleanUser || !cleanPass) {
    return jsonResponse({ ok: false, status: 400, message: '请输入账号和密码' });
  }

  const configured = getConfiguredAdmins();
  const dyn = listDynamicAdminsRaw();
  if (configured.length === 0 && dyn.length === 0) {
    return jsonResponse({
      ok: false,
      status: 500,
      message: '尚未配置管理员账号。请先在 Apps Script「项目设置 → 脚本属性」中添加 ADMIN_ACCOUNTS。',
    });
  }

  if (isAccountLocked(cleanUser)) {
    return jsonResponse({
      ok: false,
      status: 429,
      message: '密码连续输错次数过多，该账号已暂时锁定 10 分钟，请稍后再试。',
    });
  }

  for (let i = 0; i < configured.length; i++) {
    const acc = configured[i];
    if (acc.username.toLowerCase() === cleanUser.toLowerCase()) {
      if (acc.password === cleanPass) {
        clearLoginFailures(cleanUser);
        return jsonResponse({
          ok: true,
          token: signToken(acc.username),
          user: { username: acc.username },
          storage: getStorageMeta(),
          message: '登录成功，欢迎 ' + acc.username,
        });
      }
      const fails = recordLoginFailure(cleanUser);
      const left = Math.max(0, MAX_LOGIN_FAILURES - fails);
      return jsonResponse({
        ok: false,
        status: 401,
        message: left > 0 ? '账号或密码错误（还剩 ' + left + ' 次尝试机会）' : '密码错误次数过多，账号已锁定 10 分钟。',
      });
    }
  }

  for (let i = 0; i < dyn.length; i++) {
    const acc = dyn[i];
    if (acc.username.toLowerCase() === cleanUser.toLowerCase()) {
      if (verifyDynamicPassword(cleanPass, acc.passwordHash)) {
        clearLoginFailures(cleanUser);
        return jsonResponse({
          ok: true,
          token: signToken(acc.username),
          user: { username: acc.username },
          storage: getStorageMeta(),
          message: '登录成功，欢迎 ' + acc.username,
        });
      }
      const fails = recordLoginFailure(cleanUser);
      const left = Math.max(0, MAX_LOGIN_FAILURES - fails);
      return jsonResponse({
        ok: false,
        status: 401,
        message: left > 0 ? '账号或密码错误（还剩 ' + left + ' 次尝试机会）' : '密码错误次数过多，账号已锁定 10 分钟。',
      });
    }
  }

  recordLoginFailure(cleanUser);
  return jsonResponse({ ok: false, status: 401, message: '账号或密码错误，请重新输入。' });
}

function getPublicAdminsList() {
  const list = [];
  const configured = getConfiguredAdmins();
  for (let i = 0; i < configured.length; i++) {
    list.push({
      username: configured[i].username,
      source: 'env',
      createdBy: '脚本属性',
      createdAt: '',
    });
  }
  const dyn = listDynamicAdminsRaw();
  for (let i = 0; i < dyn.length; i++) {
    list.push({
      username: dyn[i].username,
      source: 'dynamic',
      createdBy: dyn[i].createdBy || '',
      createdAt: dyn[i].createdAt || '',
    });
  }
  return list;
}

function handleAddDynamicAdmin(username, password, actor) {
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  if (!cleanUser) return { ok: false, status: 400, message: '请填写管理员用户名' };
  if (!/^[a-zA-Z0-9._\-\u4e00-\u9fa5]{2,32}$/.test(cleanUser)) {
    return { ok: false, status: 400, message: '用户名需为 2-32 位中英文、数字或 ._ -' };
  }
  if (cleanPass.length < 8) return { ok: false, status: 400, message: '为了安全，密码至少需要 8 位字符' };
  if (hasConfiguredAdmin(cleanUser)) {
    return { ok: false, status: 409, message: '管理员「' + cleanUser + '」已存在' };
  }
  const entry = {
    username: cleanUser,
    passwordHash: hashDynamicPassword(cleanPass),
    createdBy: actor,
    createdAt: new Date().toISOString(),
  };
  const res = addAdminRaw(entry);
  if (!res.ok) return res;
  return {
    ok: true,
    admin: {
      username: entry.username,
      source: 'dynamic',
      createdBy: entry.createdBy,
      createdAt: entry.createdAt,
    },
    message: '已新增管理员「' + entry.username + '」',
  };
}

// ==================== 数据校验 ====================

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

function isPaidScreenshotMissing(paid, screenshotUrl, screenshotData) {
  if (String(paid || '').trim() !== '是') return false;
  if (String(screenshotData || '').trim()) return false;
  if (String(screenshotUrl || '').trim()) return false;
  return true;
}

function validateRecordInput(payload, existingPaymentScreenshotOrOptions) {
  const errors = {};
  const options =
    existingPaymentScreenshotOrOptions && typeof existingPaymentScreenshotOrOptions === 'object'
      ? existingPaymentScreenshotOrOptions
      : { existingPaymentScreenshot: existingPaymentScreenshotOrOptions };
  const existingScreenshot = String(options.existingPaymentScreenshot || '').trim();
  const requirePaymentScreenshot = options.requirePaymentScreenshot !== false;
  const name = String(payload && payload.name !== undefined ? payload.name : '').trim();
  if (!name) errors.name = '请填写 Name/称号';

  const email = String(payload && payload.email !== undefined ? payload.email : '').trim();
  if (!email) {
    errors.email = '请填写 Email';
  } else if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.email = '请输入有效的 Email 地址';
  }

  const wechat = String(payload && payload.wechat !== undefined ? payload.wechat : '').trim();
  const telegram = String(payload && payload.telegram !== undefined ? payload.telegram : '').trim();
  const phone = String(payload && payload.phone !== undefined ? payload.phone : '').trim();

  const plan = String(payload && payload.plan !== undefined ? payload.plan : '').trim();
  if (ALLOWED_PLANS.indexOf(plan) === -1) {
    errors.plan = '购买方案请五选一：Claude / Gemini / ChatGPT / Grok / TBD';
  }

  let planDetail = String(
    payload && payload.planDetail !== undefined ? payload.planDetail : ''
  ).trim();
  if (plan === 'Grok' && planDetail === 'Preimum') {
    planDetail = 'Premium';
  }
  if (ALLOWED_PLANS.indexOf(plan) !== -1) {
    const allowedDetails = PLAN_OPTIONS_MAP[plan] || [];
    if (plan === 'TBD') {
      if (planDetail.length > 300) errors.planDetail = 'TBD 备注最多 300 个字符';
    } else if (allowedDetails.indexOf(planDetail) === -1) {
      errors.planDetail = '请选择 ' + plan + ' 的具体计划（' + allowedDetails.join(' / ') + '）';
    }
  }

  let price = 0;
  const rawPrice = payload ? payload.price : '';
  if (rawPrice === '' || rawPrice === null || rawPrice === undefined) {
    errors.price = '请填写客户成交价（不确定先填 0）';
  } else {
    const parsed = Number(rawPrice);
    if (!isFinite(parsed) || parsed < 0) {
      errors.price = '客户成交价需为大于或等于 0 的数字';
    } else {
      price = Math.round(parsed * 100) / 100;
    }
  }

  const rawCompanyReceived = payload ? payload.companyReceivedAmount : '';
  const companyReceivedAmountProvided = !(
    rawCompanyReceived === '' ||
    rawCompanyReceived === null ||
    rawCompanyReceived === undefined
  );
  let companyReceivedAmount;
  if (companyReceivedAmountProvided) {
    const parsedCompanyReceived = Number(rawCompanyReceived);
    if (!isFinite(parsedCompanyReceived) || parsedCompanyReceived < 0) {
      errors.companyReceivedAmount = '公司实收首付需为大于或等于 0 的数字';
    } else {
      companyReceivedAmount = Math.round(parsedCompanyReceived * 100) / 100;
    }
  }

  const currency = String(payload && payload.currency !== undefined ? payload.currency : '')
    .trim()
    .toUpperCase();
  if (!currency) errors.currency = '请填写币种（如 CNY / USD / SGD）';

  const paid = String(payload && payload.paid !== undefined ? payload.paid : '').trim();
  if (ALLOWED_YES_NO.indexOf(paid) === -1) errors.paid = '是否支付请选择「是」或「否」';

  const delivered = String(payload && payload.delivered !== undefined ? payload.delivered : '').trim();
  if (ALLOWED_YES_NO.indexOf(delivered) === -1) errors.delivered = '是否交付请选择「是」或「否」';

  let deliveryEmail = '';
  let accountStatus = '';
  if (delivered === '是') {
    deliveryEmail = String(
      payload && payload.deliveryEmail !== undefined ? payload.deliveryEmail : ''
    ).trim();
    if (!deliveryEmail) {
      errors.deliveryEmail = '已交付时，交付号邮箱为必填项';
    } else if (deliveryEmail.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(deliveryEmail)) {
      errors.deliveryEmail = '请输入有效的交付号邮箱地址';
    }

    accountStatus = String(
      payload && payload.accountStatus !== undefined ? payload.accountStatus : ''
    )
      .trim()
      .toUpperCase();
    if (ALLOWED_ACCOUNT_STATUS.indexOf(accountStatus) === -1) {
      errors.accountStatus = '已交付时，账号状态必须选择 ON 或 OFF';
    }
  }

  const startDate = String(payload && payload.startDate !== undefined ? payload.startDate : '').trim();
  if (!startDate) {
    errors.startDate = '请填写方案开始时间（DD/MM/YYYY 或 0）';
  } else if (!isValidStartDate(startDate)) {
    errors.startDate = '日期格式需为 DD/MM/YYYY（如 09/12/2026），不确定请填 0';
  }

  const nextRenewalDate = String(
    payload && payload.nextRenewalDate !== undefined ? payload.nextRenewalDate : ''
  ).trim();
  if (!nextRenewalDate) {
    errors.nextRenewalDate = '请填写下次续费时间（DD/MM/YYYY 或 0）';
  } else if (!isValidStartDate(nextRenewalDate)) {
    errors.nextRenewalDate = '下次续费时间格式需为 DD/MM/YYYY（如 09/01/2027），不确定请填 0';
  }

  const warrantyTier = normalizeWarrantyTier(
    payload && payload.warrantyTier !== undefined ? payload.warrantyTier : ''
  );
  if (warrantyTier && ALLOWED_WARRANTY_TIER.indexOf(warrantyTier) === -1) {
    errors.warrantyTier = 'Warranty Tier 请选择「包退款」或「不退款」';
  }

  const paymentScreenshot = String(
    payload && payload.paymentScreenshot !== undefined ? payload.paymentScreenshot : ''
  ).trim();
  if (paymentScreenshot && !isSafePaymentScreenshotUrl(paymentScreenshot)) {
    errors.paymentScreenshot = '收款截图链接无效';
  }

  const paymentScreenshotData = String(
    payload && payload.paymentScreenshotData !== undefined ? payload.paymentScreenshotData : ''
  ).trim();
  let paymentScreenshotMime = String(
    payload && payload.paymentScreenshotMime !== undefined ? payload.paymentScreenshotMime : ''
  )
    .trim()
    .toLowerCase();
  if (paymentScreenshotMime === 'image/jpg') paymentScreenshotMime = 'image/jpeg';
  const paymentScreenshotFileName = String(
    payload && payload.paymentScreenshotFileName !== undefined
      ? payload.paymentScreenshotFileName
      : ''
  ).trim();

  if (paymentScreenshotData) {
    if (paymentScreenshotData.length > 3600000) {
      errors.paymentScreenshot = '收款截图过大，请压缩后再上传';
    } else if (
      paymentScreenshotMime &&
      ['image/jpeg', 'image/png', 'image/webp'].indexOf(paymentScreenshotMime) === -1
    ) {
      errors.paymentScreenshot = '收款截图仅支持 PNG / JPG / WebP 图片';
    }
  }

  if (
    requirePaymentScreenshot &&
    isPaidScreenshotMissing(paid, paymentScreenshot || existingScreenshot, paymentScreenshotData) &&
    !errors.paymentScreenshot
  ) {
    errors.paymentScreenshot = '已支付订单必须上传收款截图';
  }

  const keys = Object.keys(errors);
  if (keys.length > 0) {
    return { ok: false, errors: errors, message: errors[keys[0]] };
  }

  const result = {
    ok: true,
    data: {
      name: name,
      email: email,
      wechat: wechat,
      telegram: telegram,
      phone: phone,
      plan: plan,
      planDetail: planDetail,
      price: price,
      currency: currency,
      paid: paid,
      delivered: delivered,
      deliveryEmail: deliveryEmail,
      accountStatus: accountStatus,
      startDate: startDate,
      nextRenewalDate: nextRenewalDate,
      warrantyTier: warrantyTier,
      paymentScreenshot: paymentScreenshot,
      paymentScreenshotData: paymentScreenshotData,
      paymentScreenshotMime: paymentScreenshotMime,
      paymentScreenshotFileName: paymentScreenshotFileName,
    },
  };
  if (companyReceivedAmountProvided && companyReceivedAmount !== undefined) {
    result.data.companyReceivedAmount = companyReceivedAmount;
  }
  return result;
}

function normalizeWarrantyTier(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw === '包退款' || raw.toLowerCase() === 'yes') return 'Yes';
  if (raw === '不退款' || raw.toLowerCase() === 'no') return 'No';
  return raw;
}

function isSafePaymentScreenshotUrl(value) {
  const url = String(value || '').trim();
  if (!url) return true;
  if (url.length > 500) return false;
  if (url.indexOf('/uploads/screenshots/') === 0) {
    const relativePath = url.slice('/uploads/screenshots/'.length);
    if (!relativePath || relativePath.indexOf('..') !== -1 || relativePath.indexOf('\\') !== -1) {
      return false;
    }
    var decoded = relativePath;
    try {
      decoded = decodeURIComponent(relativePath);
    } catch (err) {
      return false;
    }
    if (!decoded || decoded.indexOf('..') !== -1 || decoded.indexOf('\\') !== -1 || decoded.charAt(0) === '/') {
      return false;
    }
    const segments = decoded.split('/');
    if (segments.length === 1) {
      return /^[A-Za-z0-9._-]{1,120}$/.test(segments[0]);
    }
    const folderOk = function (segment) {
      return (
        Boolean(segment) &&
        segment !== '.' &&
        segment !== '..' &&
        segment.length <= 120 &&
        /^[\w\u00C0-\uFFFF @._+\-]+$/.test(segment)
      );
    };
    const fileOk = function (segment) {
      return /^[A-Za-z0-9._-]{1,120}$/.test(segment);
    };
    if (segments.length === 2) {
      return folderOk(segments[0]) && fileOk(segments[1]);
    }
    if (segments.length !== 3) return false;
    return folderOk(segments[0]) && folderOk(segments[1]) && fileOk(segments[2]);
  }
  return /^https:\/\/(drive\.google\.com|docs\.google\.com)\//i.test(url);
}

function generateRecordId() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Utilities.getUuid().replace(/-/g, '').slice(0, 6).toUpperCase();
  return 'GS-' + stamp + '-' + rand;
}

// ==================== 表格读写与自动无损迁移 ====================

function styleHeaderRow(sheet, headers) {
  const headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange.setValues([headers]);
  headerRange.setFontWeight('bold');
  headerRange.setBackground('#153B2E');
  headerRange.setFontColor('#FFFDF8');
  sheet.setFrozenRows(1);
}

function styleExtraHeaderRow(sheet) {
  const extraRange = sheet.getRange(1, EXTRA_COLUMN_START, 1, EXTRA_HEADERS.length);
  extraRange.setValues([EXTRA_HEADERS]);
  extraRange.setFontWeight('bold');
  extraRange.setBackground('#153B2E');
  extraRange.setFontColor('#FFFDF8');
}

function ensureExtraHeaders(sheet) {
  const extraRow = sheet.getRange(1, EXTRA_COLUMN_START, 1, EXTRA_HEADERS.length).getValues()[0];
  if (
    String(extraRow[0] || '') !== EXTRA_HEADERS[0] ||
    String(extraRow[1] || '') !== EXTRA_HEADERS[1]
  ) {
    styleExtraHeaderRow(sheet);
  }
}

function ensureRecordsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(RECORDS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(RECORDS_SHEET_NAME);
  }
  const lastCol = RECORD_HEADERS.length;
  let firstRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const protectedAutomationHeaders = sheet.getRange('T1:Z1').getValues()[0];
  let hasProtectedAutomationColumns = false;
  for (let i = 0; i < protectedAutomationHeaders.length; i++) {
    if (String(protectedAutomationHeaders[i] || '').trim()) {
      hasProtectedAutomationColumns = true;
      break;
    }
  }

  // 自动无损迁移 1：旧 13 列表（F1 === 方案价格）-> 插入「具体计划」
  if (
    !hasProtectedAutomationColumns &&
    String(firstRow[0] || '') === 'ID' &&
    String(firstRow[5] || '') === '方案价格'
  ) {
    sheet.insertColumnAfter(5);
    firstRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  }

  // 自动无损迁移 2：旧 14 列表（K1 === 方案开始时间）-> 插入「交付号邮箱」「账号状态」「下次续费时间」
  if (
    !hasProtectedAutomationColumns &&
    String(firstRow[0] || '') === 'ID' &&
    String(firstRow[10] || '') === '方案开始时间'
  ) {
    sheet.insertColumnsAfter(10, 2);
    sheet.insertColumnAfter(13);
    firstRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  }

  // 自动无损迁移 3：旧 17 列表（C1 === 微信号）-> 插入 C「Email」与 E「Telegram账号」
  if (
    !hasProtectedAutomationColumns &&
    String(firstRow[0] || '') === 'ID' &&
    String(firstRow[2] || '') === '微信号'
  ) {
    sheet.insertColumnAfter(2);
    sheet.insertColumnAfter(4);
    styleHeaderRow(sheet, RECORD_HEADERS);
    ensureExtraHeaders(sheet);
    return sheet;
  }

  if (
    String(firstRow[0] || '') !== RECORD_HEADERS[0] ||
    String(firstRow[2] || '') !== RECORD_HEADERS[2] ||
    String(firstRow[4] || '') !== RECORD_HEADERS[4] ||
    String(firstRow[lastCol - 1] || '') !== RECORD_HEADERS[lastCol - 1]
  ) {
    styleHeaderRow(sheet, RECORD_HEADERS);
  }
  ensureExtraHeaders(sheet);
  return sheet;
}

function ensureSheet(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  const lastCol = headers.length;
  const firstRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  if (
    String(firstRow[0] || '') !== headers[0] ||
    String(firstRow[lastCol - 1] || '') !== headers[lastCol - 1]
  ) {
    styleHeaderRow(sheet, headers);
  }
  return sheet;
}

function formatCellAsText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    const dd = ('0' + value.getDate()).slice(-2);
    const mm = ('0' + (value.getMonth() + 1)).slice(-2);
    const yyyy = value.getFullYear();
    return dd + '/' + mm + '/' + yyyy;
  }
  return String(value);
}

function rowToRecord(row, extraRow, accountId) {
  const priceNum = Number(row[8]);
  const extra = extraRow || [];
  return {
    id: formatCellAsText(row[0]).trim(),
    name: formatCellAsText(row[1]),
    email: formatCellAsText(row[2]),
    wechat: formatCellAsText(row[3]),
    telegram: formatCellAsText(row[4]),
    phone: formatCellAsText(row[5]),
    plan: formatCellAsText(row[6]) || 'TBD',
    planDetail: formatCellAsText(row[7]),
    price: isFinite(priceNum) ? priceNum : 0,
    currency: formatCellAsText(row[9]) || 'CNY',
    paid: formatCellAsText(row[10]) || '否',
    delivered: formatCellAsText(row[11]) || '否',
    deliveryEmail: formatCellAsText(row[12]),
    accountStatus: formatCellAsText(row[13]),
    startDate: formatCellAsText(row[14]) || '0',
    nextRenewalDate: formatCellAsText(row[15]) || '0',
    createdAt: formatCellAsText(row[16]),
    updatedAt: formatCellAsText(row[17]),
    updatedBy: formatCellAsText(row[18]),
    warrantyTier: formatCellAsText(extra[0]).trim(),
    paymentScreenshot: formatCellAsText(extra[1]).trim(),
    accountId: formatCellAsText(accountId).trim(),
  };
}

function recordToRow(r) {
  return [
    String(r.id || ''),
    String(r.name || ''),
    String(r.email || ''),
    String(r.wechat || ''),
    String(r.telegram || ''),
    String(r.phone || ''),
    String(r.plan || 'TBD'),
    String(r.planDetail || ''),
    Number(r.price) || 0,
    String(r.currency || 'CNY'),
    String(r.paid || '否'),
    String(r.delivered || '否'),
    String(r.deliveryEmail || ''),
    String(r.accountStatus || ''),
    String(r.startDate || '0'),
    String(r.nextRenewalDate || '0'),
    String(r.createdAt || ''),
    String(r.updatedAt || ''),
    String(r.updatedBy || ''),
  ];
}

function writeRecordRow(sheet, rowIndex, record) {
  const range = sheet.getRange(rowIndex, 1, 1, CORE_COLUMN_COUNT);
  const formats = [
    ['@', '@', '@', '@', '@', '@', '@', '@', '0.##', '@', '@', '@', '@', '@', '@', '@', '@', '@', '@'],
  ];
  range.setNumberFormats(formats);
  range.setValues([recordToRow(record)]);

  const extraRange = sheet.getRange(rowIndex, EXTRA_COLUMN_START, 1, EXTRA_HEADERS.length);
  extraRange.setNumberFormats([['@', '@']]);
  extraRange.setValues([[String(record.warrantyTier || ''), String(record.paymentScreenshot || '')]]);
}

function readRecordRows(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return { coreRows: [], extraRows: [], accountRows: [] };
  }
  return {
    coreRows: sheet.getRange(2, 1, lastRow - 1, CORE_COLUMN_COUNT).getValues(),
    extraRows: sheet.getRange(2, EXTRA_COLUMN_START, lastRow - 1, EXTRA_HEADERS.length).getValues(),
    accountRows: sheet.getRange(2, ACCOUNT_ID_COLUMN, lastRow - 1, 1).getValues(),
  };
}

function listRecords() {
  const sheet = ensureRecordsSheet();
  const packed = readRecordRows(sheet);
  const list = [];
  for (let i = 0; i < packed.coreRows.length; i++) {
    if (String(packed.coreRows[i][0] || '').trim()) {
      list.push(
        rowToRecord(
          packed.coreRows[i],
          packed.extraRows[i] || [],
          packed.accountRows[i] ? packed.accountRows[i][0] : ''
        )
      );
    }
  }
  return list;
}

function findRecordById(id) {
  const target = String(id || '').trim();
  if (!target) return null;
  const records = listRecords();
  for (let i = 0; i < records.length; i++) {
    if (String(records[i].id || '').trim() === target) return records[i];
  }
  return null;
}

// 忽略 T:Z 等 ARRAYFORMULA 列；只按 A:B（ID / Name）判断最后一条订单
function findNextRecordRow(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return 2;
  const rows = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = rows.length - 1; i >= 0; i--) {
    for (let j = 0; j < 2; j++) {
      const value = rows[i][j];
      if (value !== null && value !== undefined && String(value).trim() !== '') {
        return i + 3;
      }
    }
  }
  return 2;
}

function createRecordRow(record) {
  const sheet = ensureRecordsSheet();
  const nextRow = findNextRecordRow(sheet);
  writeRecordRow(sheet, nextRow, record);
  return record;
}

function updateRecord(id, data, expectedUpdatedAt, actor) {
  const sheet = ensureRecordsSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return { ok: false, status: 404, message: '未找到该条记录。' };
  }
  const packed = readRecordRows(sheet);
  const rows = packed.coreRows;
  let foundIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === String(id || '').trim()) {
      foundIdx = i;
      break;
    }
  }
  if (foundIdx === -1) {
    return { ok: false, status: 404, message: '未找到该条记录。' };
  }

  const existing = rowToRecord(
    rows[foundIdx],
    packed.extraRows[foundIdx] || [],
    packed.accountRows[foundIdx] ? packed.accountRows[foundIdx][0] : ''
  );
  if (expectedUpdatedAt && existing.updatedAt && existing.updatedAt !== expectedUpdatedAt) {
    return {
      ok: false,
      status: 409,
      code: 'CONFLICT',
      currentRecord: existing,
      message:
        '该记录已被其他管理员更新' +
        (existing.updatedBy ? '（操作人：' + existing.updatedBy + '）' : '') +
        '，请加载最新数据后再修改。',
    };
  }

  const screenshot = resolvePaymentScreenshot(
    {
      deliveryEmail: data.deliveryEmail,
      paymentScreenshot: data.paymentScreenshot,
      paymentScreenshotData: data.paymentScreenshotData,
      paymentScreenshotMime: data.paymentScreenshotMime,
      startDate: data.startDate,
      plan: data.plan,
      planDetail: data.planDetail,
      id: existing.id,
      orderId: existing.id,
    },
    existing.paymentScreenshot || '',
    existing.id
  );
  if (!screenshot.ok) {
    return {
      ok: false,
      status: 400,
      message: screenshot.message,
      errors: { paymentScreenshot: screenshot.message },
    };
  }
  const updated = {
    id: existing.id,
    name: data.name,
    email: data.email,
    wechat: data.wechat,
    telegram: data.telegram,
    phone: data.phone,
    plan: data.plan,
    planDetail: data.planDetail,
    price: Number(data.price) || 0,
    currency: data.currency,
    paid: data.paid,
    delivered: data.delivered,
    deliveryEmail: data.deliveryEmail,
    accountStatus: data.accountStatus,
    startDate: data.startDate,
    nextRenewalDate: data.nextRenewalDate,
    warrantyTier: data.warrantyTier || '',
    paymentScreenshot: screenshot.url,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
    updatedBy: actor || existing.updatedBy || '',
    accountId: existing.accountId || '',
  };

  writeRecordRow(sheet, foundIdx + 2, updated);
  return { ok: true, record: updated, message: '已保存对「' + updated.name + '」的修改' };
}

function deleteRecord(id) {
  const sheet = ensureRecordsSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return false;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === String(id || '').trim()) {
      sheet.deleteRow(i + 2);
      return true;
    }
  }
  return false;
}

/**
 * Authenticated screenshot preview (v20).
 * Payment screenshots are stored PRIVATE in Drive, so browsers on GitHub Pages cannot
 * render them directly. Logged-in GoodSir users fetch the bytes through this action.
 * Only image files inside the "GoodSir Payment Screenshots" folder tree are served.
 */
var SCREENSHOT_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

function extractDriveFileIdGs(value) {
  var raw = String(value || '').replace(/^\s+|\s+$/g, '');
  if (!raw) return '';
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw;
  var m = /\/(?:file\/d|d)\/([A-Za-z0-9_-]{10,})/.exec(raw);
  if (m) return m[1];
  m = /[?&]id=([A-Za-z0-9_-]{10,})/.exec(raw);
  if (m) return m[1];
  return '';
}

function findScreenshotRootFolderForPreview() {
  var configuredId = getScreenshotFolderId();
  if (configuredId) {
    try {
      return DriveApp.getFolderById(configuredId);
    } catch (err) {
      return null;
    }
  }
  var existing = DriveApp.getFoldersByName(SCREENSHOT_FOLDER_NAME);
  return existing.hasNext() ? existing.next() : null;
}

function isFolderInsideScreenshotRoot(folder, rootId, depth) {
  if (!folder || depth > 10) return false;
  if (folder.getId() === rootId) return true;
  var parents = folder.getParents();
  while (parents.hasNext()) {
    if (isFolderInsideScreenshotRoot(parents.next(), rootId, depth + 1)) return true;
  }
  return false;
}

function isScreenshotFileInRoot(file, root) {
  if (!file || !root) return false;
  var rootId = root.getId();
  var parents = file.getParents();
  while (parents.hasNext()) {
    if (isFolderInsideScreenshotRoot(parents.next(), rootId, 0)) return true;
  }
  return false;
}

function getScreenshotData(fileIdOrUrl) {
  var fileId = extractDriveFileIdGs(fileIdOrUrl);
  if (!fileId) {
    return { ok: false, status: 400, message: '截图文件 ID 无效' };
  }
  var file;
  try {
    file = DriveApp.getFileById(fileId);
  } catch (err) {
    return { ok: false, status: 404, message: '未找到该截图文件' };
  }
  var root = findScreenshotRootFolderForPreview();
  if (!isScreenshotFileInRoot(file, root)) {
    return { ok: false, status: 403, message: '该文件不是收款截图' };
  }
  try {
    if (file.isTrashed()) {
      return { ok: false, status: 404, message: '该截图已被删除' };
    }
  } catch (err) {
    // isTrashed may be unavailable; continue.
  }
  var blob = file.getBlob();
  var mime = String(blob.getContentType() || '').toLowerCase();
  if (mime.indexOf('image/') !== 0) {
    return { ok: false, status: 415, message: '该文件不是图片' };
  }
  var bytes = blob.getBytes();
  if (bytes.length > SCREENSHOT_PREVIEW_MAX_BYTES) {
    return { ok: false, status: 413, message: '截图过大，请在新窗口打开原图' };
  }
  return {
    ok: true,
    fileId: fileId,
    mimeType: mime,
    dataUrl: 'data:' + mime + ';base64,' + Utilities.base64Encode(bytes),
  };
}

function getScreenshotFolder() {
  const configuredId = getScreenshotFolderId();
  if (configuredId) {
    return DriveApp.getFolderById(configuredId);
  }
  const existing = DriveApp.getFoldersByName(SCREENSHOT_FOLDER_NAME);
  const folder = existing.hasNext() ? existing.next() : DriveApp.createFolder(SCREENSHOT_FOLDER_NAME);
  try {
    getScriptProps().setProperty('SCREENSHOT_FOLDER_ID', folder.getId());
  } catch (err) {
    // Folder reuse still works even if Script Properties cannot be updated.
  }
  return folder;
}

function sanitizeFolderName(raw, fallback) {
  var name = String(raw || '').replace(/^\s+|\s+$/g, '');
  name = name.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '-');
  name = name.replace(/\.\.+/g, '.');
  name = name.replace(/\s+/g, ' ');
  name = name.replace(/^[.\-\s]+|[.\-\s]+$/g, '');
  if (name.length > 80) {
    name = name.substring(0, 80).replace(/[.\-\s]+$/g, '');
  }
  if (!name || name === '.' || name === '..') return fallback;
  return name;
}

function deliveryEmailFolderName(email) {
  const lower = String(email || '')
    .replace(/^\s+|\s+$/g, '')
    .toLowerCase();
  if (!lower) return '';
  return sanitizeFolderName(lower, '');
}

function unassignedOrderFolderName(orderId) {
  const safeId = String(orderId || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 40);
  return safeId || 'unknown-order';
}

function billingMonthKey(startDate) {
  const raw = String(startDate || '').replace(/^\s+|\s+$/g, '');
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (match && isValidStartDate(raw) && raw !== '0') {
    return match[3] + '-' + match[2];
  }
  return Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM');
}

function getOrCreateChildFolder(parent, name) {
  const existing = parent.getFoldersByName(name);
  if (existing.hasNext()) return existing.next();
  return parent.createFolder(name);
}

function getScreenshotTargetFolder(data) {
  const root = getScreenshotFolder();
  const deliveryFolder = deliveryEmailFolderName(data && data.deliveryEmail);
  if (deliveryFolder) {
    return getOrCreateChildFolder(root, deliveryFolder);
  }
  const unassigned = getOrCreateChildFolder(root, 'unassigned');
  const orderId = (data && (data.orderId || data.id)) || '';
  return getOrCreateChildFolder(unassigned, unassignedOrderFolderName(orderId));
}

function detectScreenshotMime(bytes) {
  if (!bytes || bytes.length < 12) return '';
  const b0 = bytes[0] & 0xff;
  const b1 = bytes[1] & 0xff;
  const b2 = bytes[2] & 0xff;
  const b3 = bytes[3] & 0xff;
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return 'image/jpeg';
  if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return 'image/png';
  const riff =
    String.fromCharCode(b0, b1, bytes[2] & 0xff, bytes[3] & 0xff) === 'RIFF' &&
    String.fromCharCode(bytes[8] & 0xff, bytes[9] & 0xff, bytes[10] & 0xff, bytes[11] & 0xff) ===
      'WEBP';
  if (riff) return 'image/webp';
  return '';
}

var SCREENSHOT_PROVIDERS = ['Claude', 'ChatGPT', 'Gemini', 'Grok', 'TBD'];

function screenshotProviderToken(provider) {
  var raw = String(provider || '').replace(/^\s+|\s+$/g, '');
  if (!raw) return '';
  for (var i = 0; i < SCREENSHOT_PROVIDERS.length; i++) {
    if (SCREENSHOT_PROVIDERS[i].toLowerCase() === raw.toLowerCase()) {
      raw = SCREENSHOT_PROVIDERS[i];
      break;
    }
  }
  return raw
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^[.\-_]+|[.\-_]+$/g, '')
    .slice(0, 40);
}

function resolveScreenshotProvider(data) {
  var explicit = String((data && data.provider) || '').replace(/^\s+|\s+$/g, '');
  if (explicit) return explicit;
  var plan = String((data && data.plan) || '').replace(/^\s+|\s+$/g, '');
  for (var i = 0; i < SCREENSHOT_PROVIDERS.length; i++) {
    if (SCREENSHOT_PROVIDERS[i].toLowerCase() === plan.toLowerCase()) return plan;
  }
  return '';
}

function screenshotExtension(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

function savePaymentScreenshotFile(data, recordId, kind) {
  const raw = String(data.paymentScreenshotData || '').trim();
  if (!raw) return { ok: true, url: '' };

  const dataUrlMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(raw);
  const base64 = (dataUrlMatch ? dataUrlMatch[2] : raw).replace(/\s+/g, '');
  let bytes;
  try {
    bytes = Utilities.base64Decode(base64);
  } catch (err) {
    return { ok: false, message: '收款截图无法解析' };
  }
  if (!bytes || !bytes.length) {
    return { ok: false, message: '收款截图数据为空' };
  }
  if (bytes.length > MAX_SCREENSHOT_BYTES) {
    return { ok: false, message: '收款截图过大，请压缩后再上传（上限约 2.5MB）' };
  }

  const detected = detectScreenshotMime(bytes);
  if (!detected) {
    return { ok: false, message: '收款截图仅支持 PNG / JPG / WebP 图片' };
  }

  const folder = getScreenshotTargetFolder({
    deliveryEmail: data && data.deliveryEmail,
    orderId: (data && (data.orderId || data.id)) || recordId,
    id: data && data.id,
  });
  const safeId = String(recordId || 'shot').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'shot';
  const kindToken = String(kind || '')
    .replace(/^\s+|\s+$/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 20);
  const planSource = String((data && (data.planDetail || data.plan)) || '')
    .replace(/^\s+|\s+$/g, '');
  const providerToken = screenshotProviderToken(resolveScreenshotProvider(data));
  const planToken = planSource
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^[.\-_]+|[.\-_]+$/g, '')
    .slice(0, 40);
  const monthKey = billingMonthKey(data && data.startDate);
  let monthPart = monthKey;
  if (kindToken) monthPart += '-' + kindToken;
  if (providerToken) monthPart += '-' + providerToken;
  if (planToken && planToken.toLowerCase() !== providerToken.toLowerCase()) monthPart += '-' + planToken;
  const fileName =
    monthPart +
    '_' +
    safeId +
    '_' +
    Date.now() +
    '_' +
    Utilities.getUuid().replace(/-/g, '').slice(0, 8) +
    '.' +
    screenshotExtension(detected);
  const blob = Utilities.newBlob(bytes, detected, fileName);
  const file = folder.createFile(blob);
  try {
    file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
  } catch (err) {
    // Newly created Drive files are private by default.
  }
  return { ok: true, url: file.getUrl() };
}

function resolvePaymentScreenshot(data, existingUrl, recordId) {
  if (data && data.paymentScreenshotData) {
    return savePaymentScreenshotFile(data, recordId, 'initial');
  }
  const incomingUrl = String((data && data.paymentScreenshot) || '').trim();
  if (incomingUrl) return { ok: true, url: incomingUrl };
  return { ok: true, url: String(existingUrl || '') };
}

function attachPaymentScreenshot(record, existingUrl) {
  const screenshot = resolvePaymentScreenshot(record || {}, existingUrl, record && record.id);
  if (!screenshot.ok) return screenshot;
  const next = {};
  const src = record || {};
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) {
    next[keys[i]] = src[keys[i]];
  }
  next.warrantyTier = normalizeWarrantyTier(src.warrantyTier);
  next.paymentScreenshot = screenshot.url;
  delete next.paymentScreenshotData;
  delete next.paymentScreenshotMime;
  delete next.paymentScreenshotFileName;
  return { ok: true, record: next };
}

function listDynamicAdminsRaw() {
  const sheet = ensureSheet(ADMINS_SHEET_NAME, ADMIN_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const rows = sheet.getRange(2, 1, lastRow - 1, ADMIN_HEADERS.length).getValues();
  const admins = [];
  for (let i = 0; i < rows.length; i++) {
    const username = formatCellAsText(rows[i][0]).trim();
    if (username) {
      admins.push({
        username: username,
        passwordHash: formatCellAsText(rows[i][1]).trim(),
        createdBy: formatCellAsText(rows[i][2]).trim(),
        createdAt: formatCellAsText(rows[i][3]).trim(),
      });
    }
  }
  return admins;
}

function addAdminRaw(admin) {
  const sheet = ensureSheet(ADMINS_SHEET_NAME, ADMIN_HEADERS);
  const existing = listDynamicAdminsRaw();
  const targetLower = String(admin.username || '').trim().toLowerCase();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].username.toLowerCase() === targetLower) {
      return { ok: false, status: 409, message: '管理员「' + admin.username + '」已存在' };
    }
  }
  const nextRow = Math.max(sheet.getLastRow() + 1, 2);
  const range = sheet.getRange(nextRow, 1, 1, ADMIN_HEADERS.length);
  range.setNumberFormats([['@', '@', '@', '@']]);
  range.setValues([[admin.username, admin.passwordHash, admin.createdBy || '', admin.createdAt]]);
  return { ok: true, admin: admin };
}

function removeAdmin(username) {
  const sheet = ensureSheet(ADMINS_SHEET_NAME, ADMIN_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return false;
  const names = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  const targetLower = String(username || '').trim().toLowerCase();
  for (let i = 0; i < names.length; i++) {
    if (String(names[i][0] || '').trim().toLowerCase() === targetLower) {
      sheet.deleteRow(i + 2);
      return true;
    }
  }
  return false;
}

// ==================== Pricing 只读（销售定价，不读内部成本表） ====================

function findSheetByNameInsensitive(ss, name) {
  const exact = ss.getSheetByName(name);
  if (exact) return exact;
  const target = String(name || '').trim().toLowerCase();
  if (!target) return null;
  const sheets = ss.getSheets();
  for (let i = 0; i < sheets.length; i++) {
    if (String(sheets[i].getName() || '').trim().toLowerCase() === target) {
      return sheets[i];
    }
  }
  return null;
}

function pricingCellText(value) {
  if (value === null || value === undefined) return '';
  if (Object.prototype.toString.call(value) === '[object Date]') {
    const dd = ('0' + value.getDate()).slice(-2);
    const mm = ('0' + (value.getMonth() + 1)).slice(-2);
    return dd + '/' + mm + '/' + value.getFullYear();
  }
  return String(value).replace(/^\s+|\s+$/g, '');
}

function pricingFilledCount(row) {
  let count = 0;
  for (let i = 0; i < row.length; i++) {
    if (pricingCellText(row[i])) count += 1;
  }
  return count;
}

function pricingRowIsEmpty(row) {
  return pricingFilledCount(row) === 0;
}

function pricingTrimTrailingEmptyCells(row) {
  const next = [];
  for (let i = 0; i < row.length; i++) next.push(pricingCellText(row[i]));
  while (next.length && !next[next.length - 1]) next.pop();
  return next;
}

function normalizePricingRows(values) {
  const source = values || [];
  const rows = [];
  for (let i = 0; i < source.length; i++) {
    const raw = source[i] || [];
    const row = [];
    for (let j = 0; j < raw.length; j++) row.push(pricingCellText(raw[j]));
    rows.push(row);
  }
  while (rows.length && pricingRowIsEmpty(rows[rows.length - 1])) rows.pop();

  let maxCol = 0;
  for (let r = 0; r < rows.length; r++) {
    const trimmed = pricingTrimTrailingEmptyCells(rows[r]);
    if (trimmed.length > maxCol) maxCol = trimmed.length;
  }
  const normalized = [];
  for (let r = 0; r < rows.length; r++) {
    const next = rows[r].slice(0, maxCol);
    while (next.length < maxCol) next.push('');
    normalized.push(next);
  }
  return normalized;
}

function pricingJoinNonEmpty(row) {
  const parts = [];
  const src = row || [];
  for (let i = 0; i < src.length; i++) {
    const text = pricingCellText(src[i]);
    if (text) parts.push(text);
  }
  return parts.join(' · ');
}

function looksLikePricingSectionTitle(row) {
  const first = pricingCellText(row && row[0]);
  if (!first) return false;
  if (pricingFilledCount(row) === 1) return true;
  return /^\d+[\.、．]/.test(first) && pricingFilledCount(row) <= 2;
}

function looksLikePricingTableHeader(row) {
  return pricingFilledCount(row) >= 3 && !looksLikePricingSectionTitle(row);
}

function looksLikePricingTermsRow(row) {
  const filled = pricingFilledCount(row);
  return filled >= 1 && filled <= 2 && !looksLikePricingSectionTitle(row);
}

function padPricingRowToHeaders(row, headers) {
  const width = Math.max(headers.length, pricingTrimTrailingEmptyCells(row).length);
  const next = [];
  for (let i = 0; i < width; i++) next.push(pricingCellText(row[i]));
  return next;
}

function parsePricingSheetValues(values) {
  const rows = normalizePricingRows(values);
  let cursor = 0;
  while (cursor < rows.length && pricingRowIsEmpty(rows[cursor])) cursor += 1;

  const title = cursor < rows.length ? pricingJoinNonEmpty(rows[cursor]) : '';
  if (title) cursor += 1;
  while (cursor < rows.length && pricingRowIsEmpty(rows[cursor])) cursor += 1;

  let subtitle = '';
  if (cursor < rows.length) {
    const candidate = pricingJoinNonEmpty(rows[cursor]);
    const numberedSection = /^\d+[\.、．]/.test(pricingCellText(rows[cursor][0]));
    if (candidate && !numberedSection && !looksLikePricingTableHeader(rows[cursor])) {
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
    if (pricingRowIsEmpty(row)) continue;

    if (looksLikePricingSectionTitle(row)) {
      startSection(pricingJoinNonEmpty(row));
      continue;
    }

    if (!current) startSection('');

    if (current.kind !== 'terms' && current.headers.length === 0 && looksLikePricingTableHeader(row)) {
      current.kind = 'table';
      current.headers = pricingTrimTrailingEmptyCells(row);
      continue;
    }

    if (current.kind === 'table' || current.headers.length > 0) {
      current.kind = 'table';
      current.rows.push(padPricingRowToHeaders(row, current.headers));
      continue;
    }

    if (looksLikePricingTermsRow(row) || current.kind === 'terms') {
      current.kind = 'terms';
      const detailsParts = [];
      for (let i = 1; i < row.length; i++) {
        const text = pricingCellText(row[i]);
        if (text) detailsParts.push(text);
      }
      current.terms.push({
        term: pricingCellText(row[0]),
        details: detailsParts.join(' · '),
      });
      continue;
    }

    current.kind = 'table';
    current.headers = pricingTrimTrailingEmptyCells(row);
  }

  const kept = [];
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (section.title || section.headers.length || section.rows.length || section.terms.length) {
      kept.push(section);
    }
  }

  return {
    title: title,
    subtitle: subtitle,
    sections: kept,
    rows: rows,
  };
}

function readPricingSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = findSheetByNameInsensitive(ss, PRICING_SHEET_NAME);
  if (!sheet) {
    return {
      ok: false,
      status: 404,
      message: '未找到 Pricing 工作表。请确认 Google Sheet 中存在名为 Pricing 的标签页。',
    };
  }

  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  let values = [];
  if (lastRow >= 1 && lastCol >= 1) {
    values = sheet.getRange(1, 1, lastRow, lastCol).getDisplayValues();
  }

  const parsed = parsePricingSheetValues(values);
  return {
    ok: true,
    source: 'sheets',
    sheetName: sheet.getName(),
    title: parsed.title,
    subtitle: parsed.subtitle,
    sections: parsed.sections,
    rows: parsed.rows,
    fetchedAt: new Date().toISOString(),
  };
}

// ==================== Transactions 独立流水 ====================

function ensureTransactionsSheet() {
  const sheet = ensureSheet(TRANSACTIONS_SHEET_NAME, TRANSACTION_HEADERS);
  const headerJ = String(sheet.getRange(1, 10).getValue() || '');
  const headerN = String(sheet.getRange(1, TRANSACTION_HEADERS.length).getValue() || '');
  if (headerJ !== TRANSACTION_HEADERS[9] || headerN !== TRANSACTION_HEADERS[TRANSACTION_HEADERS.length - 1]) {
    styleHeaderRow(sheet, TRANSACTION_HEADERS);
  }
  return sheet;
}

function parseScreenshotUrls(value) {
  if (Object.prototype.toString.call(value) === '[object Array]') {
    return uniqueScreenshotUrls(value);
  }
  const raw = String(value || '').replace(/^\s+|\s+$/g, '');
  if (!raw) return [];
  if (raw.charAt(0) === '[') {
    try {
      const parsed = JSON.parse(raw);
      if (Object.prototype.toString.call(parsed) === '[object Array]') {
        return uniqueScreenshotUrls(parsed);
      }
    } catch (err) {
      // Fall through to newline parsing.
    }
  }
  return uniqueScreenshotUrls(raw.split(/\r?\n+/));
}

function uniqueScreenshotUrls(list) {
  const seen = {};
  const urls = [];
  for (let i = 0; i < (list || []).length; i++) {
    const url = String(list[i] || '').replace(/^\s+|\s+$/g, '');
    if (!url || seen[url]) continue;
    seen[url] = true;
    urls.push(url);
  }
  return urls;
}

function serializeScreenshotUrls(value) {
  return parseScreenshotUrls(value).join('\n');
}

function collectScreenshotUploads(payload) {
  const uploads = [];
  const src = payload || {};
  function pushUpload(item) {
    if (!item) return;
    if (typeof item === 'string') {
      const data = String(item).replace(/^\s+|\s+$/g, '');
      if (data) uploads.push({ data: data, mime: '', fileName: '' });
      return;
    }
    const data = String(item.data || item.screenshotData || item.paymentScreenshotData || '').replace(/^\s+|\s+$/g, '');
    if (!data) return;
    uploads.push({
      data: data,
      mime: String(item.mime || item.screenshotMime || item.paymentScreenshotMime || ''),
      fileName: String(item.fileName || item.screenshotFileName || item.paymentScreenshotFileName || ''),
    });
  }
  if (Object.prototype.toString.call(src.screenshots) === '[object Array]') {
    for (let i = 0; i < src.screenshots.length; i++) pushUpload(src.screenshots[i]);
  }
  const single = String(src.screenshotData || src.paymentScreenshotData || '').replace(/^\s+|\s+$/g, '');
  if (single) {
    pushUpload({
      data: single,
      mime: src.screenshotMime || src.paymentScreenshotMime,
      fileName: src.screenshotFileName || src.paymentScreenshotFileName,
    });
  }
  return uploads;
}

function attachScreenshotFields(tx) {
  const urls = parseScreenshotUrls(
    tx && tx.screenshotUrls && tx.screenshotUrls.length ? tx.screenshotUrls : tx && tx.screenshotUrl
  );
  tx.screenshotUrls = urls;
  tx.screenshotUrl = urls[0] || '';
  return tx;
}

function generateTransactionId() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Utilities.getUuid().replace(/-/g, '').slice(0, 6).toUpperCase();
  return 'TX-' + stamp + '-' + rand;
}

function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

function isValidIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').replace(/^\s+|\s+$/g, ''));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2199 || month < 1 || month > 12) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function ddMmYyyyToIso(value) {
  const raw = String(value || '').replace(/^\s+|\s+$/g, '');
  if (!raw || raw === '0' || !isValidStartDate(raw)) return '';
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (!match) return '';
  return match[3] + '-' + match[2] + '-' + match[1];
}

function isoToDdMmYyyy(value) {
  const raw = String(value || '').replace(/^\s+|\s+$/g, '');
  if (!isValidIsoDate(raw)) return '';
  const parts = raw.split('-');
  return parts[2] + '/' + parts[1] + '/' + parts[0];
}

function todayIsoDate() {
  return Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd');
}

function normalizeTransactionDate(value) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, 'Asia/Hong_Kong', 'yyyy-MM-dd');
  }
  const raw = String(value || '').replace(/^\s+|\s+$/g, '');
  if (!raw) return '';
  if (isValidIsoDate(raw)) return raw;
  return ddMmYyyyToIso(raw);
}

function recordDateToIso(record) {
  if (!record) return todayIsoDate();
  const fromStart = ddMmYyyyToIso(record.startDate);
  if (fromStart) return fromStart;
  const created = String(record.createdAt || '').replace(/^\s+|\s+$/g, '');
  if (/^\d{4}-\d{2}-\d{2}/.test(created)) return created.slice(0, 10);
  return todayIsoDate();
}

function normalizeTransactionType(value) {
  const raw = String(value || '').replace(/^\s+|\s+$/g, '');
  if (TRANSACTION_TYPES.indexOf(raw) !== -1) return raw;
  const lower = raw.toLowerCase();
  if (lower === 'initial' || raw === '首付' || raw === '首付补录') return 'Initial';
  if (lower === 'upgrade' || raw === '升级' || raw === '升级补差') return 'Upgrade';
  if (lower === 'renewal' || raw === '续费') return 'Renewal';
  if (lower === 'refund' || raw === '退款') return 'Refund';
  return '';
}

function isTruthyFlag(value) {
  if (value === true || value === 1) return true;
  const raw = String(value || '')
    .replace(/^\s+|\s+$/g, '')
    .toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === '是';
}

function transactionToRow(tx) {
  return [
    String(tx.id || ''),
    String(tx.orderId || ''),
    String(tx.accountId || ''),
    String(tx.deliveryEmail || ''),
    String(tx.type || ''),
    String(tx.plan || ''),
    Number(tx.amount) || 0,
    String(tx.currency || 'CNY'),
    String(tx.transactionDate || ''),
    serializeScreenshotUrls(tx.screenshotUrls && tx.screenshotUrls.length ? tx.screenshotUrls : tx.screenshotUrl),
    String(tx.notes || ''),
    String(tx.operator || ''),
    String(tx.createdAt || ''),
    String(tx.provider || ''),
  ];
}

function rowToTransaction(row) {
  const amountNum = Number(row && row[6]);
  return attachScreenshotFields({
    id: formatCellAsText(row && row[0]).trim(),
    orderId: formatCellAsText(row && row[1]).trim(),
    accountId: formatCellAsText(row && row[2]).trim(),
    deliveryEmail: formatCellAsText(row && row[3]).trim(),
    type: normalizeTransactionType(row && row[4]) || formatCellAsText(row && row[4]).trim(),
    plan: formatCellAsText(row && row[5]).trim(),
    amount: isFinite(amountNum) ? roundMoney(Math.abs(amountNum)) : 0,
    currency: formatCellAsText(row && row[7]).trim() || 'CNY',
    transactionDate: normalizeTransactionDate(row && row[8]) || formatCellAsText(row && row[8]).trim(),
    screenshotUrl: String(row && row[9] != null ? row[9] : '').replace(/^\s+|\s+$/g, ''),
    notes: formatCellAsText(row && row[10]).trim(),
    operator: formatCellAsText(row && row[11]).trim(),
    createdAt: formatCellAsText(row && row[12]).trim(),
    // Column N (Provider) is absent on legacy 13-column rows.
    provider: formatCellAsText(row && row[13]).trim(),
    synthetic: false,
  });
}

function listTransactions(orderId) {
  const sheet = ensureTransactionsSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const rows = sheet.getRange(2, 1, lastRow - 1, TRANSACTION_HEADERS.length).getValues();
  const target = String(orderId || '').replace(/^\s+|\s+$/g, '');
  const list = [];
  for (let i = 0; i < rows.length; i++) {
    if (!formatCellAsText(rows[i][0]).trim()) continue;
    const tx = rowToTransaction(rows[i]);
    if (target && tx.orderId !== target) continue;
    list.push(tx);
  }
  return list;
}

function findTransactionById(id) {
  const target = String(id || '').replace(/^\s+|\s+$/g, '');
  if (!target) return null;
  const list = listTransactions('');
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === target) return list[i];
  }
  return null;
}

function hasInitialTransaction(transactions, orderId) {
  const target = String(orderId || '').replace(/^\s+|\s+$/g, '');
  for (let i = 0; i < (transactions || []).length; i++) {
    const tx = transactions[i];
    if (String(tx.orderId || '').trim() === target && tx.type === 'Initial' && !tx.synthetic) {
      return true;
    }
  }
  return false;
}

function sortTransactionsChronologically(list) {
  const next = (list || []).slice();
  next.sort(function (a, b) {
    const dateCmp = String(a.transactionDate || '').localeCompare(String(b.transactionDate || ''));
    if (dateCmp !== 0) return dateCmp;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
  return next;
}

function buildBaselineInitial(record) {
  if (!record || record.paid !== '是') return null;
  return {
    id: 'BASELINE-' + record.id,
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
    provider: record.plan || '',
    synthetic: true,
  };
}

function buildOrderTimeline(record, transactions) {
  const orderTx = [];
  const target = record ? String(record.id || '').trim() : '';
  for (let i = 0; i < (transactions || []).length; i++) {
    if (String(transactions[i].orderId || '').trim() === target) orderTx.push(transactions[i]);
  }
  const timeline = [];
  if (record && !hasInitialTransaction(orderTx, record.id)) {
    const baseline = buildBaselineInitial(record);
    if (baseline) timeline.push(baseline);
  }
  for (let i = 0; i < orderTx.length; i++) {
    const copy = {};
    const keys = Object.keys(orderTx[i]);
    for (let k = 0; k < keys.length; k++) copy[keys[k]] = orderTx[i][keys[k]];
    copy.synthetic = false;
    timeline.push(copy);
  }
  return sortTransactionsChronologically(timeline);
}

function computeOrderTotals(record, transactions) {
  const timeline = record
    ? buildOrderTimeline(record, transactions)
    : sortTransactionsChronologically(transactions || []);
  let totalPaid = 0;
  let totalRefunded = 0;
  for (let i = 0; i < timeline.length; i++) {
    const tx = timeline[i];
    const amount = roundMoney(Math.abs(Number(tx.amount) || 0));
    if (tx.type === 'Refund') totalRefunded = roundMoney(totalRefunded + amount);
    else if (tx.type === 'Initial' || tx.type === 'Upgrade' || tx.type === 'Renewal') {
      totalPaid = roundMoney(totalPaid + amount);
    }
  }
  return {
    totalPaid: totalPaid,
    totalRefunded: totalRefunded,
    netReceived: roundMoney(totalPaid - totalRefunded),
    timeline: timeline,
  };
}

function computeLedgerSummaries(records, transactions) {
  const summaries = {};
  for (let i = 0; i < (records || []).length; i++) {
    const record = records[i];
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

function getTransactionsPayload(orderId) {
  const records = listRecords();
  const all = listTransactions('');
  const target = String(orderId || '').replace(/^\s+|\s+$/g, '');
  const transactions = target ? listTransactions(target) : all;
  const payload = {
    ok: true,
    transactions: transactions,
    summaries: computeLedgerSummaries(records, all),
  };
  if (target) {
    let record = null;
    for (let i = 0; i < records.length; i++) {
      if (records[i].id === target) {
        record = records[i];
        break;
      }
    }
    const totals = computeOrderTotals(record, transactions);
    payload.record = record;
    payload.timeline = totals.timeline;
    payload.totalPaid = totals.totalPaid;
    payload.totalRefunded = totals.totalRefunded;
    payload.netReceived = totals.netReceived;
  }
  return payload;
}

function validateTransactionInput(payload, existingScreenshot) {
  const errors = {};
  const orderId = String(payload && payload.orderId !== undefined ? payload.orderId : '').replace(/^\s+|\s+$/g, '');
  if (!orderId) errors.orderId = '请指定订单 ID';

  const type = normalizeTransactionType(payload && payload.type);
  if (!type) errors.type = '请选择流水类型：首付 / 升级 / 续费 / 退款';

  const plan = String(payload && payload.plan !== undefined ? payload.plan : '').replace(/^\s+|\s+$/g, '');
  if (plan.length > 80) errors.plan = '计划名称最多 80 个字符';

  let amount = 0;
  const rawAmount = payload ? payload.amount : '';
  if (rawAmount === '' || rawAmount === null || rawAmount === undefined) {
    errors.amount = '请填写金额';
  } else {
    const parsed = Number(rawAmount);
    if (!isFinite(parsed) || parsed < 0) {
      errors.amount = '金额需为大于或等于 0 的数字（退款也请填正数）';
    } else {
      amount = roundMoney(parsed);
    }
  }

  const currency =
    String(payload && payload.currency !== undefined ? payload.currency : 'CNY')
      .replace(/^\s+|\s+$/g, '')
      .toUpperCase() || 'CNY';

  const transactionDate = normalizeTransactionDate(
    payload && (payload.transactionDate || payload.date)
  );
  if (!transactionDate) errors.transactionDate = '交易日期需为 YYYY-MM-DD';

  const notes = String(payload && payload.notes !== undefined ? payload.notes : '').replace(/^\s+|\s+$/g, '');
  if (notes.length > 500) errors.notes = '备注最多 500 个字符';

  const screenshotUrls = parseScreenshotUrls(
    payload && (payload.screenshotUrls || payload.screenshotUrl || payload.paymentScreenshot)
      ? payload.screenshotUrls || payload.screenshotUrl || payload.paymentScreenshot
      : ''
  );
  for (let i = 0; i < screenshotUrls.length; i++) {
    if (!isSafePaymentScreenshotUrl(screenshotUrls[i])) {
      errors.screenshotUrl = '截图链接无效';
      break;
    }
  }

  const screenshots = collectScreenshotUploads(payload || {});
  const appendScreenshots = isTruthyFlag(payload && payload.appendScreenshots);
  const existingCount = parseScreenshotUrls(existingScreenshot).length;
  if (screenshots.length + (appendScreenshots ? existingCount : screenshotUrls.length) > 8) {
    errors.screenshotUrl = '每笔流水最多 8 张截图';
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
  for (let i = 0; i < screenshots.length; i++) {
    if (screenshots[i].data.length > 3600000) {
      errors.screenshotUrl = '截图过大，请压缩后再上传';
      break;
    }
  }

  const syncParent = isTruthyFlag(payload && payload.syncParent);
  const syncPlanDetail = String(
    payload && (payload.syncPlanDetail || payload.planDetail)
      ? payload.syncPlanDetail || payload.planDetail
      : ''
  ).replace(/^\s+|\s+$/g, '');
  const syncNextRenewalDate = String(
    payload && payload.syncNextRenewalDate !== undefined ? payload.syncNextRenewalDate : ''
  ).replace(/^\s+|\s+$/g, '');
  const rawSyncPrice =
    payload && payload.syncPrice !== undefined && payload.syncPrice !== null
      ? payload.syncPrice
      : payload && payload.newPrice !== undefined && payload.newPrice !== null
        ? payload.newPrice
        : '';
  const syncPriceProvided = String(rawSyncPrice).replace(/^\s+|\s+$/g, '') !== '';
  let syncPrice = '';
  if (syncParent) {
    if (type !== 'Upgrade' && type !== 'Renewal') {
      errors.syncParent = '只有升级或续费可以同步更新订单';
    }
    if (syncNextRenewalDate && !isValidStartDate(syncNextRenewalDate)) {
      errors.syncNextRenewalDate = '下次续费时间格式需为 DD/MM/YYYY 或 0';
    }
    if (syncPriceProvided) {
      const parsedSyncPrice =
        typeof rawSyncPrice === 'number' || typeof rawSyncPrice === 'string'
          ? Number(String(rawSyncPrice).replace(/^\s+|\s+$/g, ''))
          : NaN;
      if (!isFinite(parsedSyncPrice) || parsedSyncPrice < 0) {
        errors.syncPrice = '同步后的客户成交价需为大于或等于 0 的数字';
      } else {
        syncPrice = Math.round(parsedSyncPrice * 100) / 100;
      }
    }
  }

  const keys = Object.keys(errors);
  if (keys.length > 0) {
    return { ok: false, errors: errors, message: errors[keys[0]] };
  }

  return {
    ok: true,
    data: {
      orderId: orderId,
      type: type,
      plan: plan,
      amount: amount,
      currency: currency,
      transactionDate: transactionDate,
      notes: notes,
      screenshotUrl: screenshotUrls[0] || '',
      screenshotUrls: screenshotUrls,
      screenshots: screenshots,
      screenshotData: screenshots[0] ? screenshots[0].data : '',
      screenshotMime: screenshots[0] ? screenshots[0].mime : '',
      screenshotFileName: screenshots[0] ? screenshots[0].fileName : '',
      appendScreenshots: appendScreenshots,
      syncParent: syncParent,
      syncPlanDetail: syncParent && type === 'Upgrade' ? syncPlanDetail || plan : '',
      syncNextRenewalDate: syncParent ? syncNextRenewalDate : '',
      syncPrice: syncParent && syncPriceProvided ? syncPrice : '',
      existingScreenshot: String(existingScreenshot || ''),
    },
  };
}

function resolveTransactionScreenshots(data, record, transactionId, existingUrl) {
  const kept = data && data.appendScreenshots
    ? parseScreenshotUrls(existingUrl)
    : parseScreenshotUrls(
        data && data.screenshotUrls && data.screenshotUrls.length
          ? data.screenshotUrls
          : (data && data.screenshotUrl) || existingUrl
      );
  const uploaded = [];
  const shots = (data && data.screenshots) || [];
  for (let i = 0; i < shots.length; i++) {
    const saved = savePaymentScreenshotFile(
      {
        paymentScreenshotData: shots[i].data,
        paymentScreenshotMime: shots[i].mime,
        deliveryEmail: (record && record.deliveryEmail) || '',
        orderId: record && record.id,
        id: record && record.id,
        provider: (record && record.plan) || '',
        plan: (data && data.plan) || (record && (record.planDetail || record.plan)) || '',
        startDate: isoToDdMmYyyy(data && data.transactionDate) || record.startDate,
      },
      transactionId,
      String((data && data.type) || '').toLowerCase()
    );
    if (!saved.ok) return saved;
    if (saved.url) uploaded.push(saved.url);
  }
  const urls = parseScreenshotUrls(kept.concat(uploaded));
  return { ok: true, urls: urls, url: urls[0] || '' };
}

function writeTransactionRow(sheet, rowIndex, tx) {
  const range = sheet.getRange(rowIndex, 1, 1, TRANSACTION_HEADERS.length);
  range.setNumberFormats([['@', '@', '@', '@', '@', '@', '0.##', '@', '@', '@', '@', '@', '@', '@']]);
  range.setValues([transactionToRow(tx)]);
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

function orderSignInEmail(record) {
  if (!record) return '';
  const deliveryEmail = String(record.deliveryEmail || '').replace(/^\s+|\s+$/g, '');
  if (deliveryEmail) return deliveryEmail;
  return String(record.email || '').replace(/^\s+|\s+$/g, '');
}

function orderPlanLabel(record) {
  if (!record) return '';
  const plan = String(record.plan || '').replace(/^\s+|\s+$/g, '');
  const detail = String(record.planDetail || '').replace(/^\s+|\s+$/g, '');
  if (plan && detail) {
    if (plan === 'TBD') return detail;
    return plan + ' ' + detail;
  }
  return detail || plan;
}

function formatOrderCrossRef(record) {
  const email = orderSignInEmail(record) || '未填交付号邮箱';
  const plan = orderPlanLabel(record) || '未填方案';
  return email + ' (' + plan + ')';
}

function remainingRefundableNet(record, transactions) {
  return computeOrderTotals(record, transactions).netReceived;
}

var SHUTDOWN_NO_REFUND_REASONS = ['到期未续费', '无质保', '超 10 天质保期', '已抵扣至新单', '其他'];

function hasRefundTransaction(transactions, orderId) {
  var target = String(orderId || '').replace(/^\s+|\s+$/g, '');
  for (var i = 0; i < (transactions || []).length; i++) {
    var tx = transactions[i];
    if (String(tx.orderId || '').trim() === target && tx.type === 'Refund' && !tx.synthetic) {
      return true;
    }
  }
  return false;
}

function normalizeAccountStatusValue(value) {
  return String(value || '')
    .replace(/^\s+|\s+$/g, '')
    .toUpperCase();
}

function isPaidOnToOffTransition(existing, next) {
  if (!existing || !next) return false;
  return (
    existing.paid === '是' &&
    normalizeAccountStatusValue(existing.accountStatus) === 'ON' &&
    normalizeAccountStatusValue(next.accountStatus) === 'OFF'
  );
}

function parseShutdownRefund(payload) {
  var raw = payload && payload.shutdownRefund;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Object.prototype.toString.call(raw) === '[object Array]') {
    return { invalid: true };
  }
  return raw;
}

function formatNoRefundNotes(reason, extraNotes) {
  var base = '关停无需退款：' + String(reason || '').replace(/^\s+|\s+$/g, '');
  var extra = String(extraNotes || '').replace(/^\s+|\s+$/g, '');
  if (!extra) return base;
  if (extra.indexOf('关停无需退款：') === 0) return extra;
  return base + '；' + extra;
}

function validateShutdownRefund(options) {
  var existing = options && options.existing;
  var next = options && options.next;
  var shutdownRefund = options && options.shutdownRefund;
  var transactions = (options && options.transactions) || [];
  if (!isPaidOnToOffTransition(existing, next)) {
    return { ok: true, required: false, alreadyHasRefund: false, data: null };
  }
  var alreadyHasRefund = hasRefundTransaction(transactions, existing && existing.id);
  if (alreadyHasRefund) {
    return { ok: true, required: false, alreadyHasRefund: true, data: null };
  }
  var missingMessage = '已支付订单从 ON 关停为 OFF 时，请登记退款或选择无需退款原因。';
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

  var errors = {};
  var mode = String(shutdownRefund.mode || '').replace(/^\s+|\s+$/g, '');
  var notes = String(shutdownRefund.notes !== undefined ? shutdownRefund.notes : '').replace(/^\s+|\s+$/g, '');
  var screenshots = collectScreenshotUploads(shutdownRefund);
  var transactionDate = normalizeTransactionDate(
    shutdownRefund.transactionDate || shutdownRefund.date || todayIsoDate()
  );
  if (notes.length > 500) errors.notes = '备注最多 500 个字符';
  if (!transactionDate) errors.transactionDate = '退款日期需为 YYYY-MM-DD';
  if (screenshots.length > 8) errors.screenshotUrl = '每笔流水最多 8 张截图';
  for (var s = 0; s < screenshots.length; s++) {
    if (screenshots[s].data.length > 3600000) {
      errors.screenshotUrl = '截图过大，请压缩后再上传';
      break;
    }
  }

  var amount = 0;
  var reason = '';
  var formattedNotes = notes;
  if (mode === 'refund') {
    var parsed = parseMoneyField(shutdownRefund.amount);
    if (parsed.omitted || parsed.invalid || parsed.value <= 0) {
      errors.amount = '退款金额需大于 0';
    } else {
      amount = parsed.value;
      var remaining = remainingRefundableNet(existing, transactions);
      if (amount > remaining) {
        errors.amount = '退款金额不能超过当前可退余额（¥' + remaining + '）';
      }
    }
    if (!notes && screenshots.length === 0) {
      errors.notes = '有退款时请填写备注或上传退款截图';
    }
  } else if (mode === 'no_refund') {
    reason = String(shutdownRefund.reason || '').replace(/^\s+|\s+$/g, '');
    if (SHUTDOWN_NO_REFUND_REASONS.indexOf(reason) === -1) {
      errors.reason = '请选择无需退款原因';
    } else if (reason === '其他' && !notes) {
      errors.notes = '选择「其他」时请填写补充说明';
    }
    amount = 0;
    formattedNotes = formatNoRefundNotes(reason, notes);
    if (formattedNotes.length > 500) errors.notes = '备注最多 500 个字符';
  } else {
    errors.shutdownRefund = '请选择「有退款」或「无需退款（¥0）」';
  }

  var errorKeys = Object.keys(errors);
  if (errorKeys.length > 0) {
    return {
      ok: false,
      required: true,
      alreadyHasRefund: false,
      errors: errors,
      message: errors[errorKeys[0]],
    };
  }
  return {
    ok: true,
    required: true,
    alreadyHasRefund: false,
    data: {
      mode: mode,
      amount: amount,
      reason: reason,
      notes: formattedNotes,
      extraNotes: notes,
      transactionDate: transactionDate,
      screenshots: screenshots,
      currency: (existing && existing.currency) || 'CNY',
      plan: (existing && (existing.planDetail || existing.plan)) || '',
    },
  };
}

function prepareShutdownRefundOrReject(existing, next, payload) {
  return validateShutdownRefund({
    existing: existing,
    next: next,
    shutdownRefund: parseShutdownRefund(payload),
    transactions: existing && existing.id ? listTransactions(existing.id) : [],
  });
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

function restoreRecordAfterFailedShutdown(existing, actor) {
  if (!existing || !existing.id) return;
  var sheet = ensureRecordsSheet();
  var packed = readRecordRows(sheet);
  var rows = packed.coreRows;
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === String(existing.id || '').trim()) {
      writeRecordRow(sheet, i + 2, existing);
      return;
    }
  }
}

function parseRefundOffset(payload) {
  const raw = payload && payload.refundOffset;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Object.prototype.toString.call(raw) === '[object Array]') {
    return { invalid: true };
  }
  return {
    sourceOrderId: String(raw.sourceOrderId || '').replace(/^\s+|\s+$/g, ''),
    offsetAmount: raw.offsetAmount,
    cashPaidAmount: raw.cashPaidAmount,
  };
}

function parseMoneyField(value) {
  if (value === '' || value === null || value === undefined) return { omitted: true, value: null };
  const parsed = Number(value);
  if (!isFinite(parsed)) return { omitted: false, value: null, invalid: true };
  return { omitted: false, value: roundMoney(parsed) };
}

function validateRefundOffset(options) {
  const refundOffset = options && options.refundOffset;
  const paid = options && options.paid;
  const newInitialAmount = options && options.newInitialAmount;
  const sourceRecord = options && options.sourceRecord;
  const sourceTransactions = (options && options.sourceTransactions) || [];
  const errors = {};
  if (!refundOffset || refundOffset.invalid) {
    errors.refundOffset = '退款抵扣信息无效';
    return { ok: false, errors: errors, message: errors.refundOffset };
  }
  if (paid !== '是') {
    errors.refundOffset = '只有已支付订单才能关联旧单退款抵扣';
  }

  const sourceOrderId = String(refundOffset.sourceOrderId || '').replace(/^\s+|\s+$/g, '');
  if (!sourceOrderId) errors.sourceOrderId = '请选择要抵扣的旧订单';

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
    sourceRemainingNet = remainingRefundableNet(sourceRecord, sourceTransactions);
    if (offsetAmount !== undefined && offsetAmount > sourceRemainingNet) {
      errors.offsetAmount = '旧单可退余额不足（当前可退 ¥' + sourceRemainingNet + '）';
    }
  }

  const keys = Object.keys(errors);
  if (keys.length > 0) {
    return { ok: false, errors: errors, message: errors[keys[0]] };
  }
  return {
    ok: true,
    data: {
      sourceOrderId: sourceOrderId,
      offsetAmount: offsetAmount,
      cashPaidAmount: cashPaidAmount,
      newInitialAmount: initialAmount,
      sourceRemainingNet: sourceRemainingNet,
    },
  };
}

function validateRefundOffsetForCreate(record, refundOffset) {
  const sourceOrderId = refundOffset && refundOffset.sourceOrderId;
  const sourceRecord = sourceOrderId ? findRecordById(sourceOrderId) : null;
  const sourceTx = sourceRecord ? listTransactions(sourceRecord.id) : [];
  return validateRefundOffset({
    refundOffset: refundOffset,
    paid: record && record.paid,
    newInitialAmount: resolveInitialCompanyAmount(record, record && record.companyReceivedAmount),
    sourceRecord: sourceRecord,
    sourceTransactions: sourceTx,
  });
}

function buildOffsetInitialNotes(sourceRecord, offsetAmount, cashPaidAmount, userNotes) {
  const auto =
    '含旧单 ' +
    formatOrderCrossRef(sourceRecord) +
    ' 退款抵扣 ¥' +
    roundMoney(offsetAmount) +
    ' + 实付 ¥' +
    roundMoney(cashPaidAmount);
  const extra = String(userNotes || '').replace(/^\s+|\s+$/g, '');
  if (!extra || extra === '订单首付') return auto;
  if (extra.indexOf(auto) !== -1) return extra;
  return auto + '；' + extra;
}

function buildOffsetRefundNotes(newRecord) {
  return '退款抵扣转入新单 ' + formatOrderCrossRef(newRecord);
}

function writeNewTransaction(tx) {
  const sheet = ensureTransactionsSheet();
  const nextRow = Math.max(sheet.getLastRow() + 1, 2);
  writeTransactionRow(sheet, nextRow, tx);
  return tx;
}

function maybeLogInitialTransaction(record, actor, refundOffset) {
  if (!record || record.paid !== '是') return null;
  const existing = listTransactions(record.id);
  if (hasInitialTransaction(existing, record.id)) return null;

  if (!refundOffset) {
    const tx = {
      id: generateTransactionId(),
      orderId: record.id,
      accountId: record.accountId || '',
      deliveryEmail: record.deliveryEmail || '',
      type: 'Initial',
      plan: record.planDetail || record.plan || '',
      amount: resolveInitialCompanyAmount(record, record.companyReceivedAmount),
      currency: record.currency || 'CNY',
      transactionDate: recordDateToIso(record),
      screenshotUrl: record.paymentScreenshot || '',
      screenshotUrls: parseScreenshotUrls(record.paymentScreenshot || ''),
      notes: '订单首付',
      operator: actor || record.updatedBy || '',
      createdAt: new Date().toISOString(),
      provider: record.plan || '',
    };
    writeNewTransaction(tx);
    return { ok: true, transaction: tx };
  }

  const checked = validateRefundOffsetForCreate(record, refundOffset);
  if (!checked.ok) {
    deleteRecord(record.id);
    return {
      ok: false,
      status: 400,
      message: checked.message,
      errors: checked.errors,
    };
  }

  const sourceRecord = findRecordById(checked.data.sourceOrderId);
  const shot = record.paymentScreenshot || '';
  const initial = {
    id: generateTransactionId(),
    orderId: record.id,
    accountId: record.accountId || '',
    deliveryEmail: record.deliveryEmail || '',
    type: 'Initial',
    plan: record.planDetail || record.plan || '',
    amount: resolveInitialCompanyAmount(record, record.companyReceivedAmount),
    currency: record.currency || 'CNY',
    transactionDate: recordDateToIso(record),
    screenshotUrl: shot,
    screenshotUrls: parseScreenshotUrls(shot),
    notes: buildOffsetInitialNotes(
      sourceRecord,
      checked.data.offsetAmount,
      checked.data.cashPaidAmount
    ),
    operator: actor || record.updatedBy || '',
    createdAt: new Date().toISOString(),
    provider: record.plan || '',
  };
  writeNewTransaction(initial);

  try {
    const refundTx = {
      id: generateTransactionId(),
      orderId: sourceRecord.id,
      accountId: sourceRecord.accountId || '',
      deliveryEmail: sourceRecord.deliveryEmail || '',
      type: 'Refund',
      plan: sourceRecord.planDetail || sourceRecord.plan || '',
      amount: checked.data.offsetAmount,
      currency: sourceRecord.currency || record.currency || 'CNY',
      transactionDate: recordDateToIso(record),
      screenshotUrl: shot,
      screenshotUrls: parseScreenshotUrls(shot),
      notes: buildOffsetRefundNotes(record),
      operator: actor || record.updatedBy || '',
      createdAt: new Date().toISOString(),
      provider: sourceRecord.plan || '',
    };
    writeNewTransaction(refundTx);
  } catch (err) {
    try {
      deleteTransactionRow(initial.id);
    } catch (rollbackErr) {}
    try {
      deleteRecord(record.id);
    } catch (rollbackErr) {}
    return {
      ok: false,
      status: 500,
      message: '旧单退款抵扣写入失败，已回滚首付流水',
    };
  }
  return { ok: true, transaction: initial };
}

function hasSyncPrice(data) {
  return Boolean(data) && data.syncPrice !== undefined && data.syncPrice !== null && data.syncPrice !== '';
}

// Check the synced 具体计划 against the order's 购买方案 (only knowable once the order is loaded).
// A legacy / custom value already stored on the order stays allowed so it is not rejected unchanged.
function validateParentSyncAgainstOrder(record, data) {
  if (!record || !data || !data.syncParent || data.type !== 'Upgrade') return { ok: true };
  let detail = String(data.syncPlanDetail || '').replace(/^\s+|\s+$/g, '');
  if (!detail) return { ok: true };
  const plan = String(record.plan || '').replace(/^\s+|\s+$/g, '');
  if (plan === 'Grok' && detail === 'Preimum') detail = 'Premium';
  const allowed = PLAN_OPTIONS_MAP[plan] || [];
  if (plan === 'TBD' || !allowed.length) return { ok: true };
  let current = String(record.planDetail || '').replace(/^\s+|\s+$/g, '');
  if (plan === 'Grok' && current === 'Preimum') current = 'Premium';
  if (allowed.indexOf(detail) === -1 && detail !== current) {
    const message = '请选择 ' + plan + ' 的具体计划（' + allowed.join(' / ') + '）';
    return { ok: false, status: 400, message: message, errors: { syncPlanDetail: message } };
  }
  return { ok: true };
}

function syncParentOrderFromTransaction(record, data, actor) {
  if (!record || !data || !data.syncParent) return record;
  if (data.type !== 'Upgrade' && data.type !== 'Renewal') return record;
  const nextPlanDetail =
    data.type === 'Upgrade' && data.syncPlanDetail ? data.syncPlanDetail : record.planDetail;
  const nextRenewal = data.syncNextRenewalDate ? data.syncNextRenewalDate : record.nextRenewalDate;
  const nextPrice = hasSyncPrice(data) ? Number(data.syncPrice) : record.price;
  if (
    nextPlanDetail === record.planDetail &&
    nextRenewal === record.nextRenewalDate &&
    Number(nextPrice) === Number(record.price)
  ) {
    return record;
  }
  const sheet = ensureRecordsSheet();
  const packed = readRecordRows(sheet);
  let foundIdx = -1;
  for (let i = 0; i < packed.coreRows.length; i++) {
    if (String(packed.coreRows[i][0] || '').trim() === String(record.id || '').trim()) {
      foundIdx = i;
      break;
    }
  }
  if (foundIdx === -1) return record;
  const updated = {
    id: record.id,
    name: record.name,
    email: record.email,
    wechat: record.wechat,
    telegram: record.telegram,
    phone: record.phone,
    plan: record.plan,
    planDetail: nextPlanDetail,
    price: nextPrice,
    currency: record.currency,
    paid: record.paid,
    delivered: record.delivered,
    deliveryEmail: record.deliveryEmail,
    accountStatus: record.accountStatus,
    startDate: record.startDate,
    nextRenewalDate: nextRenewal,
    warrantyTier: record.warrantyTier || '',
    paymentScreenshot: record.paymentScreenshot || '',
    createdAt: record.createdAt,
    updatedAt: new Date().toISOString(),
    updatedBy: actor || record.updatedBy || '',
    accountId: record.accountId || '',
  };
  writeRecordRow(sheet, foundIdx + 2, updated);
  return updated;
}

function addTransaction(payload, actor) {
  const validated = validateTransactionInput(payload || {}, '');
  if (!validated.ok) {
    return { ok: false, status: 400, message: validated.message, errors: validated.errors };
  }
  const record = findRecordById(validated.data.orderId);
  if (!record) {
    return { ok: false, status: 404, message: '未找到对应订单。' };
  }
  const syncCheck = validateParentSyncAgainstOrder(record, validated.data);
  if (!syncCheck.ok) {
    return syncCheck;
  }
  const existingTx = listTransactions(record.id);
  if (validated.data.type === 'Initial' && hasInitialTransaction(existingTx, record.id)) {
    return { ok: false, status: 409, message: '该订单已有首付流水，请勿重复补录。' };
  }
  const transactionId = generateTransactionId();
  const screenshot = resolveTransactionScreenshots(validated.data, record, transactionId, '');
  if (!screenshot.ok) {
    return {
      ok: false,
      status: 400,
      message: screenshot.message,
      errors: { screenshotUrl: screenshot.message },
    };
  }
  const tx = attachScreenshotFields({
    id: transactionId,
    orderId: record.id,
    accountId: record.accountId || '',
    deliveryEmail: record.deliveryEmail || '',
    type: validated.data.type,
    plan: validated.data.plan || record.planDetail || record.plan || '',
    amount: validated.data.amount,
    currency: validated.data.currency || record.currency || 'CNY',
    transactionDate: validated.data.transactionDate,
    screenshotUrl: serializeScreenshotUrls(screenshot.urls),
    screenshotUrls: screenshot.urls,
    notes: validated.data.notes || '',
    operator: actor || '',
    createdAt: new Date().toISOString(),
    provider: record.plan || '',
  });
  const sheet = ensureTransactionsSheet();
  const nextRow = Math.max(sheet.getLastRow() + 1, 2);
  writeTransactionRow(sheet, nextRow, tx);
  const updatedRecord = syncParentOrderFromTransaction(record, validated.data, actor);
  const orderTx = listTransactions(record.id);
  const totals = computeOrderTotals(updatedRecord, orderTx);
  return {
    ok: true,
    transaction: tx,
    record: updatedRecord,
    timeline: totals.timeline,
    totalPaid: totals.totalPaid,
    totalRefunded: totals.totalRefunded,
    netReceived: totals.netReceived,
    message: '已记入流水',
  };
}

function updateTransactionRow(id, payload, actor) {
  const existing = findTransactionById(id);
  if (!existing) {
    return { ok: false, status: 404, message: '未找到该条流水。' };
  }
  const merged = {};
  const src = existing;
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) merged[keys[i]] = src[keys[i]];
  const incoming = payload || {};
  const incomingKeys = Object.keys(incoming);
  for (let i = 0; i < incomingKeys.length; i++) merged[incomingKeys[i]] = incoming[incomingKeys[i]];
  merged.orderId = existing.orderId;
  const validated = validateTransactionInput(
    merged,
    serializeScreenshotUrls(existing.screenshotUrls || existing.screenshotUrl || '')
  );
  if (!validated.ok) {
    return { ok: false, status: 400, message: validated.message, errors: validated.errors };
  }
  const record = findRecordById(existing.orderId);
  if (!record) {
    return { ok: false, status: 404, message: '未找到对应订单。' };
  }
  const syncCheck = validateParentSyncAgainstOrder(record, validated.data);
  if (!syncCheck.ok) {
    return syncCheck;
  }
  if (validated.data.type === 'Initial') {
    const others = [];
    const orderTx = listTransactions(record.id);
    for (let i = 0; i < orderTx.length; i++) {
      if (String(orderTx[i].id || '').trim() !== String(existing.id || '').trim()) {
        others.push(orderTx[i]);
      }
    }
    if (hasInitialTransaction(others, record.id)) {
      return { ok: false, status: 409, message: '该订单已有首付流水，请勿重复补录。' };
    }
  }
  const screenshot = resolveTransactionScreenshots(
    validated.data,
    record,
    existing.id,
    serializeScreenshotUrls(existing.screenshotUrls || existing.screenshotUrl || '')
  );
  if (!screenshot.ok) {
    return {
      ok: false,
      status: 400,
      message: screenshot.message,
      errors: { screenshotUrl: screenshot.message },
    };
  }
  const updated = attachScreenshotFields({
    id: existing.id,
    orderId: existing.orderId,
    accountId: existing.accountId || record.accountId || '',
    deliveryEmail: existing.deliveryEmail || record.deliveryEmail || '',
    type: validated.data.type,
    plan: validated.data.plan,
    amount: validated.data.amount,
    currency: validated.data.currency || existing.currency || 'CNY',
    transactionDate: validated.data.transactionDate,
    screenshotUrl: serializeScreenshotUrls(screenshot.urls),
    screenshotUrls: screenshot.urls,
    notes: validated.data.notes || '',
    operator: actor || existing.operator || '',
    createdAt: existing.createdAt,
    provider: existing.provider || record.plan || '',
  });
  const sheet = ensureTransactionsSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return { ok: false, status: 404, message: '未找到该条流水。' };
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  let foundIdx = -1;
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === String(id || '').trim()) {
      foundIdx = i;
      break;
    }
  }
  if (foundIdx === -1) return { ok: false, status: 404, message: '未找到该条流水。' };
  writeTransactionRow(sheet, foundIdx + 2, updated);
  const updatedRecord = syncParentOrderFromTransaction(record, validated.data, actor);
  const refreshedTx = listTransactions(record.id);
  const totals = computeOrderTotals(updatedRecord, refreshedTx);
  return {
    ok: true,
    transaction: updated,
    record: updatedRecord,
    timeline: totals.timeline,
    totalPaid: totals.totalPaid,
    totalRefunded: totals.totalRefunded,
    netReceived: totals.netReceived,
    message: '已更新流水',
  };
}

function deleteTransactionRow(id) {
  const sheet = ensureTransactionsSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return false;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === String(id || '').trim()) {
      sheet.deleteRow(i + 2);
      return true;
    }
  }
  return false;
}
