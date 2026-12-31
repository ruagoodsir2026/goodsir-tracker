const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const { loadEnv } = require('./lib/env');
const { AuthManager, hashPassword, validateNewAdminInput } = require('./lib/auth');
const { createStore } = require('./lib/storeFactory');
const { validateRecordInput } = require('./lib/validation');
const { LocalScreenshotStore, applyLocalScreenshotUpload } = require('./lib/screenshots');
const { generateRecordId } = require('./lib/localStore');
const {
  validateTransactionInput,
  generateTransactionId,
  computeOrderTotals,
  computeLedgerSummaries,
  buildInitialTransactionFromRecord,
  hasInitialTransaction,
  applyParentSyncPatch,
  validateParentSyncAgainstOrder,
  isoToDdMmYyyy,
  serializeScreenshotUrls,
  parseScreenshotUrls,
  normalizeTransactionScreenshots,
  parseRefundOffset,
  validateRefundOffset,
  resolveInitialCompanyAmount,
  buildOffsetInitialNotes,
  buildOffsetRefundTransaction,
  parseShutdownRefund,
  validateShutdownRefund,
  buildShutdownRefundTransactionPayload,
} = require('./lib/transactions');

loadEnv();

const PUBLIC_DIR = path.join(__dirname, 'public');
const SCREENSHOT_DIR = path.join(__dirname, 'data', 'screenshots');
const JSON_BODY_LIMIT = 16 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = JSON_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('JSON 格式解析失败'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(req, res, pathname) {
  let cleanPath = pathname === '/' ? '/index.html' : pathname;
  try {
    cleanPath = decodeURIComponent(cleanPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl =
    ext === '.html' || ext === '.css' || ext === '.js' ? 'no-cache' : 'public, max-age=3600';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500);
      res.end('Internal Server Error');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(data);
  });
}

function createApp(options = {}) {
  const auth = new AuthManager({
    accountsEnv: options.adminAccounts ?? process.env.ADMIN_ACCOUNTS,
    username: options.adminUsername ?? process.env.ADMIN_USERNAME,
    password: options.adminPassword ?? process.env.ADMIN_PASSWORD,
    secret: options.sessionSecret ?? process.env.SESSION_SECRET,
  });

  const store = options.store || createStore(options.storeOptions || {});
  const screenshotStore =
    options.screenshotStore ||
    new LocalScreenshotStore(options.screenshotDir || SCREENSHOT_DIR);
  const usesAppsScriptUploads = store.subMode === 'apps-script';

  function storeSupportsTransactions() {
    return typeof store.listTransactions === 'function' && typeof store.addTransaction === 'function';
  }

  async function maybeLogInitialTransaction(record, actor, companyReceivedAmount, refundOffset) {
    if (usesAppsScriptUploads || !storeSupportsTransactions()) return null;
    if (!record || record.paid !== '是') return null;
    const existing = await store.listTransactions({ orderId: record.id });
    if (hasInitialTransaction(existing, record.id)) return null;

    if (!refundOffset) {
      const initial = buildInitialTransactionFromRecord(record, { actor, companyReceivedAmount });
      if (!initial) return null;
      return store.addTransaction(initial);
    }

    const records = await store.list();
    const sourceRecord = records.find((item) => item.id === refundOffset.sourceOrderId) || null;
    const sourceTx = sourceRecord
      ? await store.listTransactions({ orderId: sourceRecord.id })
      : [];
    const checked = validateRefundOffset({
      refundOffset,
      paid: record.paid,
      newInitialAmount: resolveInitialCompanyAmount(record, companyReceivedAmount),
      sourceRecord,
      sourceTransactions: sourceTx,
    });
    if (!checked.ok) {
      try {
        if (record.id && typeof store.remove === 'function') {
          await store.remove(record.id);
        }
      } catch (rollbackErr) {
        console.error('[GoodSir] 回滚新订单失败:', rollbackErr.message);
      }
      const err = new Error(checked.message);
      err.statusCode = 400;
      err.errors = checked.errors;
      throw err;
    }

    const initial = buildInitialTransactionFromRecord(record, {
      actor,
      companyReceivedAmount,
      notes: buildOffsetInitialNotes({
        sourceRecord,
        offsetAmount: checked.data.offsetAmount,
        cashPaidAmount: checked.data.cashPaidAmount,
      }),
    });
    if (!initial) return null;
    const createdInitial = await store.addTransaction(initial);
    try {
      const refundTx = buildOffsetRefundTransaction({
        sourceRecord,
        newRecord: record,
        offsetAmount: checked.data.offsetAmount,
        actor,
        screenshotUrl: record.paymentScreenshot || '',
      });
      await store.addTransaction(refundTx);
    } catch (writeErr) {
      try {
        if (createdInitial && createdInitial.id && typeof store.deleteTransaction === 'function') {
          await store.deleteTransaction(createdInitial.id);
        }
      } catch (rollbackErr) {
        console.error('[GoodSir] 回滚首付流水失败:', rollbackErr.message);
      }
      try {
        if (record.id && typeof store.remove === 'function') {
          await store.remove(record.id);
        }
      } catch (rollbackErr) {
        console.error('[GoodSir] 回滚新订单失败:', rollbackErr.message);
      }
      const err = new Error(writeErr.message || '旧单退款抵扣写入失败，已回滚首付流水');
      err.statusCode = writeErr.statusCode || 500;
      throw err;
    }
    return createdInitial;
  }

  function stripTransientRecordFields(data) {
    const next = { ...(data || {}) };
    delete next.shutdownRefund;
    delete next.refundOffset;
    delete next.expectedUpdatedAt;
    return next;
  }

  async function prepareShutdownRefundOrReject(existing, nextRecord, body) {
    const parsed = parseShutdownRefund(body);
    const transactions =
      existing && storeSupportsTransactions()
        ? await store.listTransactions({ orderId: existing.id })
        : [];
    const checked = validateShutdownRefund({
      existing,
      next: nextRecord,
      shutdownRefund: parsed,
      transactions,
    });
    if (!checked.ok) {
      return { ok: false, status: 400, message: checked.message, errors: checked.errors };
    }
    return { ok: true, ...checked };
  }

  async function restoreRecordAfterFailedShutdown(existing, actor) {
    if (!existing || !existing.id) return;
    await store.update(
      existing.id,
      stripTransientRecordFields({
        name: existing.name,
        email: existing.email,
        wechat: existing.wechat,
        telegram: existing.telegram,
        phone: existing.phone,
        plan: existing.plan,
        planDetail: existing.planDetail,
        price: existing.price,
        currency: existing.currency,
        paid: existing.paid,
        delivered: existing.delivered,
        deliveryEmail: existing.deliveryEmail,
        accountStatus: existing.accountStatus,
        startDate: existing.startDate,
        nextRenewalDate: existing.nextRenewalDate,
        warrantyTier: existing.warrantyTier,
        paymentScreenshot: existing.paymentScreenshot || '',
      }),
      { actor: actor || existing.updatedBy || '' }
    );
  }

  async function createShutdownRefundTransaction(record, shutdownData, actor) {
    const payload = buildShutdownRefundTransactionPayload(record, shutdownData);
    if (usesAppsScriptUploads) {
      return store.addTransaction(
        { ...payload, operator: actor },
        { actor }
      );
    }
    const validated = validateTransactionInput(payload);
    if (!validated.ok) {
      const err = new Error(validated.message);
      err.statusCode = 400;
      err.errors = validated.errors;
      throw err;
    }
    const transactionId = generateTransactionId();
    const prepared = applyLocalTransactionScreenshots(validated.data, record, transactionId);
    return store.addTransaction({
      id: transactionId,
      orderId: record.id,
      accountId: record.accountId || '',
      deliveryEmail: record.deliveryEmail || '',
      type: prepared.type,
      plan: prepared.plan || record.planDetail || record.plan || '',
      amount: prepared.amount,
      currency: prepared.currency || record.currency || 'CNY',
      transactionDate: prepared.transactionDate,
      screenshotUrl: serializeScreenshotUrls(prepared.screenshotUrls),
      screenshotUrls: prepared.screenshotUrls || [],
      notes: prepared.notes || '',
      operator: actor,
      createdAt: new Date().toISOString(),
      provider: record.plan || '',
    });
  }

  async function prepareRefundOffsetOrReject(body, validatedRecord) {
    const parsed = parseRefundOffset(body);
    if (!parsed) return { ok: true, refundOffset: null };
    if (!storeSupportsTransactions() && !usesAppsScriptUploads) {
      return {
        ok: false,
        status: 501,
        message: '当前存储后端尚未支持 Transactions 流水。',
        errors: { refundOffset: '当前存储后端尚未支持 Transactions 流水。' },
      };
    }
    const records = await store.list();
    const sourceRecord = parsed.sourceOrderId
      ? records.find((item) => item.id === parsed.sourceOrderId) || null
      : null;
    const sourceTx =
      sourceRecord && storeSupportsTransactions()
        ? await store.listTransactions({ orderId: sourceRecord.id })
        : [];
    const checked = validateRefundOffset({
      refundOffset: parsed,
      paid: validatedRecord.paid,
      newInitialAmount: resolveInitialCompanyAmount(
        validatedRecord,
        validatedRecord.companyReceivedAmount
      ),
      sourceRecord,
      sourceTransactions: sourceTx,
    });
    if (!checked.ok) {
      return { ok: false, status: 400, message: checked.message, errors: checked.errors };
    }
    return { ok: true, refundOffset: checked.data };
  }

  function applyLocalTransactionScreenshots(data, record, transactionId, existingUrls = []) {
    const next = { ...data };
    const kept = data.appendScreenshots
      ? parseScreenshotUrls(existingUrls)
      : parseScreenshotUrls(data.screenshotUrls && data.screenshotUrls.length ? data.screenshotUrls : data.screenshotUrl);
    const uploaded = [];
    for (const shot of data.screenshots || []) {
      uploaded.push(
        screenshotStore.save(
          {
            paymentScreenshotData: shot.data,
            paymentScreenshotMime: shot.mime,
            deliveryEmail: record.deliveryEmail || '',
            orderId: record.id,
            provider: record.plan || '',
            plan: next.plan || record.planDetail || record.plan || '',
            startDate: isoToDdMmYyyy(next.transactionDate) || record.startDate,
          },
          { recordId: transactionId, kind: String(next.type || data.type || '').toLowerCase() }
        )
      );
    }
    const urls = parseScreenshotUrls([...(kept.length ? kept : parseScreenshotUrls(existingUrls)), ...uploaded]);
    next.screenshotUrls = urls;
    next.screenshotUrl = urls[0] || '';
    delete next.screenshotData;
    delete next.screenshotMime;
    delete next.screenshotFileName;
    delete next.screenshots;
    delete next.existingScreenshot;
    return next;
  }

  async function safeListDynamicAdmins() {
    if (typeof store.listAdmins !== 'function') return [];
    try {
      return await store.listAdmins();
    } catch (err) {
      console.error('[GoodSir] 读取动态管理员列表失败:', err.message);
      return [];
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      // --- Auth Endpoints ---
      if (pathname === '/api/auth/me' && method === 'GET') {
        const dynamicAdmins = await safeListDynamicAdmins();
        const session = auth.getSessionFromRequest(req, dynamicAdmins);
        if (!session) {
          return sendJson(res, 200, { authenticated: false });
        }
        return sendJson(res, 200, {
          authenticated: true,
          user: { username: session.username },
          storage: store.getStatus(),
        });
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody(req);
        const { username = '', password = '' } = body;
        const dynamicAdmins = await safeListDynamicAdmins();
        if (!auth.hasAnyConfiguredAdmin(dynamicAdmins)) {
          return sendJson(res, 500, {
            ok: false,
            message: '服务端尚未配置管理员账号，请在 .env 中设置 ADMIN_ACCOUNTS。',
          });
        }
        const matched = auth.verifyCredentials(username, password, dynamicAdmins);
        if (!matched) {
          return sendJson(res, 401, {
            ok: false,
            message: '账号或密码错误，请重新输入。',
          });
        }
        const token = auth.createToken(matched.username);
        return sendJson(
          res,
          200,
          {
            ok: true,
            user: { username: matched.username },
            storage: store.getStatus(),
            message: `登录成功，欢迎 ${matched.username}`,
          },
          { 'Set-Cookie': auth.buildSetCookieHeader(token) }
        );
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        return sendJson(
          res,
          200,
          { ok: true, message: '已退出登录' },
          { 'Set-Cookie': auth.buildClearCookieHeader() }
        );
      }

      // --- Protected API Endpoints ---
      if (pathname.startsWith('/api/')) {
        const dynamicAdmins = await safeListDynamicAdmins();
        const session = auth.getSessionFromRequest(req, dynamicAdmins);
        if (!session) {
          return sendJson(res, 401, {
            ok: false,
            message: '请先登录管理员账号。',
          });
        }

        if (pathname === '/api/status' && method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            user: { username: session.username },
            storage: store.getStatus(),
          });
        }

        if (pathname === '/api/screenshots/preview' && method === 'POST') {
          if (typeof store.getScreenshotData !== 'function') {
            return sendJson(res, 501, {
              ok: false,
              message: '当前存储后端不支持读取 Drive 截图预览。',
            });
          }
          const body = await readJsonBody(req);
          try {
            const preview = await store.getScreenshotData(body.fileId || '');
            return sendJson(res, 200, preview);
          } catch (err) {
            return sendJson(res, err.statusCode || 502, {
              ok: false,
              message: err.message || '截图加载失败',
            });
          }
        }

        if (pathname === '/api/pricing' && method === 'GET') {
          if (typeof store.getPricing !== 'function') {
            return sendJson(res, 501, {
              ok: false,
              message: '当前存储后端尚未支持读取 Pricing。',
            });
          }
          const pricing = await store.getPricing();
          return sendJson(res, 200, pricing);
        }

        // --- Admin Accounts Management ---
        if (pathname === '/api/admins' && method === 'GET') {
          const envList = auth.getEnvAccountList();
          const dynList = dynamicAdmins.map((a) => ({
            username: a.username,
            source: 'dynamic',
            createdBy: a.createdBy || '',
            createdAt: a.createdAt || '',
          }));
          return sendJson(res, 200, {
            ok: true,
            admins: [...envList, ...dynList],
            currentUser: session.username,
          });
        }

        if (pathname === '/api/admins' && method === 'POST') {
          const body = await readJsonBody(req);
          const validated = validateNewAdminInput(body.username, body.password);
          if (!validated.ok) {
            return sendJson(res, 400, { ok: false, message: validated.message });
          }
          if (auth.hasEnvUsername(validated.username)) {
            return sendJson(res, 409, {
              ok: false,
              message: `管理员「${validated.username}」已存在`,
            });
          }
          const created = await store.addAdmin({
            username: validated.username,
            passwordHash: hashPassword(validated.password),
            createdBy: session.username,
          });
          return sendJson(res, 201, {
            ok: true,
            admin: {
              username: created.username,
              source: 'dynamic',
              createdBy: created.createdBy,
              createdAt: created.createdAt,
            },
            message: `已新增管理员「${created.username}」`,
          });
        }

        const adminMatch = /^\/api\/admins\/([^/]+)$/.exec(pathname);
        if (adminMatch && method === 'DELETE') {
          const targetUser = decodeURIComponent(adminMatch[1]).trim();
          if (targetUser.toLowerCase() === session.username.toLowerCase()) {
            return sendJson(res, 400, { ok: false, message: '不能删除当前正在登录的管理员账号' });
          }
          if (auth.hasEnvUsername(targetUser)) {
            return sendJson(res, 400, {
              ok: false,
              message: '该账号来自 .env 系统配置，如需修改请直接编辑 .env 文件',
            });
          }
          const removed = await store.removeAdmin(targetUser);
          if (!removed) {
            return sendJson(res, 404, { ok: false, message: '未找到该管理员账号' });
          }
          return sendJson(res, 200, {
            ok: true,
            username: targetUser,
            message: `已移除管理员「${targetUser}」`,
          });
        }

        // --- Purchase Records CRUD ---
        if (pathname === '/api/records' && method === 'GET') {
          const records = await store.list();
          return sendJson(res, 200, {
            ok: true,
            records,
            storage: store.getStatus(),
            serverTime: new Date().toISOString(),
          });
        }

        if (pathname === '/api/records' && method === 'POST') {
          const body = await readJsonBody(req);
          const validated = validateRecordInput(body);
          if (!validated.ok) {
            return sendJson(res, 400, {
              ok: false,
              message: validated.message,
              errors: validated.errors,
            });
          }
          const offsetPrep = await prepareRefundOffsetOrReject(body, validated.data);
          if (!offsetPrep.ok) {
            return sendJson(res, offsetPrep.status, {
              ok: false,
              message: offsetPrep.message,
              errors: offsetPrep.errors,
            });
          }
          let payload = { ...validated.data };
          delete payload.refundOffset;
          if (!usesAppsScriptUploads) {
            const recordId = generateRecordId();
            payload = applyLocalScreenshotUpload(
              { ...payload, id: recordId },
              screenshotStore,
              { recordId }
            );
          } else if (offsetPrep.refundOffset) {
            payload.refundOffset = offsetPrep.refundOffset;
          }
          const created = await store.create(payload, { actor: session.username });
          try {
            await maybeLogInitialTransaction(
              created,
              session.username,
              payload.companyReceivedAmount,
              offsetPrep.refundOffset
            );
          } catch (txErr) {
            return sendJson(res, txErr.statusCode || 500, {
              ok: false,
              message: txErr.message || '流水写入失败',
              errors: txErr.errors,
            });
          }
          return sendJson(res, 201, {
            ok: true,
            record: created,
            message: `已登记「${created.name}」`,
          });
        }

        const recordIdMatch = /^\/api\/records\/([^/]+)$/.exec(pathname);
        if (recordIdMatch) {
          const id = decodeURIComponent(recordIdMatch[1]);

          if (method === 'PUT') {
            const body = await readJsonBody(req);
            const existingList = await store.list();
            const existing = existingList.find((r) => r.id === id);
            const validated = validateRecordInput(body, {
              existingPaymentScreenshot: existing ? existing.paymentScreenshot || '' : '',
              requirePaymentScreenshot: false,
            });
            if (!validated.ok) {
              return sendJson(res, 400, {
                ok: false,
                message: validated.message,
                errors: validated.errors,
              });
            }
            const expectedUpdatedAt =
              typeof body.expectedUpdatedAt === 'string' && body.expectedUpdatedAt.trim()
                ? body.expectedUpdatedAt.trim()
                : null;
            const shutdownPrep = await prepareShutdownRefundOrReject(
              existing,
              validated.data,
              body
            );
            if (!shutdownPrep.ok) {
              return sendJson(res, shutdownPrep.status, {
                ok: false,
                message: shutdownPrep.message,
                errors: shutdownPrep.errors,
              });
            }
            let payload = stripTransientRecordFields(validated.data);
            if (!usesAppsScriptUploads) {
              payload = applyLocalScreenshotUpload(payload, screenshotStore, {
                existingUrl: existing ? existing.paymentScreenshot || '' : '',
                recordId: id,
              });
            } else if (shutdownPrep.required && body.shutdownRefund) {
              payload.shutdownRefund = body.shutdownRefund;
            }
            const updated = await store.update(id, payload, {
              expectedUpdatedAt,
              actor: session.username,
            });
            if (!updated) {
              return sendJson(res, 404, {
                ok: false,
                message: '未找到该条记录。',
              });
            }
            if (!usesAppsScriptUploads && shutdownPrep.required && shutdownPrep.data) {
              try {
                await createShutdownRefundTransaction(updated, shutdownPrep.data, session.username);
              } catch (txErr) {
                try {
                  await restoreRecordAfterFailedShutdown(existing, session.username);
                } catch (rollbackErr) {
                  console.error('[GoodSir] 回滚关停订单失败:', rollbackErr.message);
                }
                return sendJson(res, txErr.statusCode || 500, {
                  ok: false,
                  message: txErr.message || '关停退款流水写入失败，已回滚账号状态',
                  errors: txErr.errors,
                });
              }
            }
            await maybeLogInitialTransaction(updated, session.username, payload.companyReceivedAmount);
            return sendJson(res, 200, {
              ok: true,
              record: updated,
              message: `已保存对「${updated.name}」的修改`,
            });
          }

          if (method === 'DELETE') {
            const removed = await store.remove(id);
            if (!removed) {
              return sendJson(res, 404, {
                ok: false,
                message: '未找到该条记录。',
              });
            }
            return sendJson(res, 200, {
              ok: true,
              id,
              message: '已删除该条记录',
            });
          }
        }

        if (pathname === '/api/transactions' && method === 'GET') {
          if (!storeSupportsTransactions()) {
            return sendJson(res, 501, {
              ok: false,
              message: '当前存储后端尚未支持 Transactions 流水。',
            });
          }
          const orderId = String(url.searchParams.get('orderId') || '').trim();
          const transactions = await store.listTransactions({ orderId });
          const records = await store.list();
          const payload = {
            ok: true,
            transactions,
            summaries: computeLedgerSummaries(records, orderId ? await store.listTransactions() : transactions),
          };
          if (orderId) {
            const record = records.find((r) => r.id === orderId) || null;
            const totals = computeOrderTotals(record, transactions);
            payload.record = record;
            payload.timeline = totals.timeline;
            payload.totalPaid = totals.totalPaid;
            payload.totalRefunded = totals.totalRefunded;
            payload.netReceived = totals.netReceived;
          }
          return sendJson(res, 200, payload);
        }

        if (pathname === '/api/transactions' && method === 'POST') {
          if (!storeSupportsTransactions()) {
            return sendJson(res, 501, {
              ok: false,
              message: '当前存储后端尚未支持 Transactions 流水。',
            });
          }
          const body = await readJsonBody(req);
          if (usesAppsScriptUploads) {
            const created = await store.addTransaction(
              { ...body, operator: session.username },
              { actor: session.username }
            );
            const records = await store.list();
            const record = records.find((r) => r.id === String(body.orderId || '').trim()) || null;
            const orderTx = await store.listTransactions({ orderId: record ? record.id : body.orderId });
            const totals = computeOrderTotals(record, orderTx);
            return sendJson(res, 201, {
              ok: true,
              transaction: created,
              record,
              timeline: totals.timeline,
              totalPaid: totals.totalPaid,
              totalRefunded: totals.totalRefunded,
              netReceived: totals.netReceived,
              message: '已记入流水',
            });
          }

          const validated = validateTransactionInput(body);
          if (!validated.ok) {
            return sendJson(res, 400, {
              ok: false,
              message: validated.message,
              errors: validated.errors,
            });
          }
          const records = await store.list();
          const record = records.find((r) => r.id === validated.data.orderId);
          if (!record) {
            return sendJson(res, 404, { ok: false, message: '未找到对应订单。' });
          }
          const syncCheck = validateParentSyncAgainstOrder(record, validated.data);
          if (!syncCheck.ok) {
            return sendJson(res, 400, { ok: false, message: syncCheck.message, errors: syncCheck.errors });
          }
          const existingTx = await store.listTransactions({ orderId: record.id });
          if (validated.data.type === 'Initial' && hasInitialTransaction(existingTx, record.id)) {
            return sendJson(res, 409, {
              ok: false,
              message: '该订单已有首付流水，请勿重复补录。',
            });
          }
          const transactionId = generateTransactionId();
          const prepared = applyLocalTransactionScreenshots(validated.data, record, transactionId);
          const created = await store.addTransaction({
            id: transactionId,
            orderId: record.id,
            accountId: record.accountId || '',
            deliveryEmail: record.deliveryEmail || '',
            type: prepared.type,
            plan: prepared.plan || record.planDetail || record.plan || '',
            amount: prepared.amount,
            currency: prepared.currency || record.currency || 'CNY',
            transactionDate: prepared.transactionDate,
            screenshotUrl: serializeScreenshotUrls(prepared.screenshotUrls),
            screenshotUrls: prepared.screenshotUrls || [],
            notes: prepared.notes || '',
            operator: session.username,
            createdAt: new Date().toISOString(),
            provider: record.plan || '',
          });
          let updatedRecord = record;
          const patch = applyParentSyncPatch(record, validated.data);
          if (patch && typeof store.patchRecordFields === 'function') {
            updatedRecord = (await store.patchRecordFields(record.id, patch, { actor: session.username })) || record;
          }
          const orderTx = await store.listTransactions({ orderId: record.id });
          const totals = computeOrderTotals(updatedRecord, orderTx);
          return sendJson(res, 201, {
            ok: true,
            transaction: created,
            record: updatedRecord,
            timeline: totals.timeline,
            totalPaid: totals.totalPaid,
            totalRefunded: totals.totalRefunded,
            netReceived: totals.netReceived,
            message: '已记入流水',
          });
        }

        const transactionIdMatch = /^\/api\/transactions\/([^/]+)$/.exec(pathname);
        if (transactionIdMatch) {
          if (!storeSupportsTransactions()) {
            return sendJson(res, 501, {
              ok: false,
              message: '当前存储后端尚未支持 Transactions 流水。',
            });
          }
          const txId = decodeURIComponent(transactionIdMatch[1]);

          if (method === 'PUT') {
            const body = await readJsonBody(req);
            if (usesAppsScriptUploads) {
              const updated = await store.updateTransaction(txId, {
                ...body,
                operator: session.username,
              });
              if (!updated) {
                return sendJson(res, 404, { ok: false, message: '未找到该条流水。' });
              }
              const records = await store.list();
              const record = records.find((r) => r.id === updated.orderId) || null;
              const orderTx = await store.listTransactions({ orderId: updated.orderId });
              const totals = computeOrderTotals(record, orderTx);
              return sendJson(res, 200, {
                ok: true,
                transaction: updated,
                record,
                timeline: totals.timeline,
                totalPaid: totals.totalPaid,
                totalRefunded: totals.totalRefunded,
                netReceived: totals.netReceived,
                message: '已更新流水',
              });
            }
            const allTx = await store.listTransactions();
            const existing = allTx.find((tx) => tx.id === txId);
            if (!existing) {
              return sendJson(res, 404, { ok: false, message: '未找到该条流水。' });
            }
            const existingNormalized = normalizeTransactionScreenshots(existing);
            const validated = validateTransactionInput(
              { ...existingNormalized, ...body, orderId: existing.orderId },
              {
                existingScreenshot: serializeScreenshotUrls(
                  existingNormalized.screenshotUrls || existingNormalized.screenshotUrl
                ),
              }
            );
            if (!validated.ok) {
              return sendJson(res, 400, {
                ok: false,
                message: validated.message,
                errors: validated.errors,
              });
            }
            const records = await store.list();
            const record = records.find((r) => r.id === existing.orderId);
            if (!record) {
              return sendJson(res, 404, { ok: false, message: '未找到对应订单。' });
            }
            const syncCheck = validateParentSyncAgainstOrder(record, validated.data);
            if (!syncCheck.ok) {
              return sendJson(res, 400, { ok: false, message: syncCheck.message, errors: syncCheck.errors });
            }
            if (validated.data.type === 'Initial') {
              const others = allTx.filter((tx) => tx.id !== txId);
              if (hasInitialTransaction(others, record.id)) {
                return sendJson(res, 409, {
                  ok: false,
                  message: '该订单已有首付流水，请勿重复补录。',
                });
              }
            }
            const prepared = applyLocalTransactionScreenshots(
              validated.data,
              record,
              txId,
              existingNormalized.screenshotUrls || []
            );
            const updated = await store.updateTransaction(txId, {
              type: prepared.type,
              plan: prepared.plan,
              amount: prepared.amount,
              currency: prepared.currency,
              transactionDate: prepared.transactionDate,
              screenshotUrl: serializeScreenshotUrls(prepared.screenshotUrls),
              screenshotUrls: prepared.screenshotUrls || [],
              notes: prepared.notes,
              operator: session.username,
            });
            let updatedRecord = record;
            const patch = applyParentSyncPatch(record, validated.data);
            if (patch && typeof store.patchRecordFields === 'function') {
              updatedRecord =
                (await store.patchRecordFields(record.id, patch, { actor: session.username })) || record;
            }
            const orderTx = await store.listTransactions({ orderId: record.id });
            const totals = computeOrderTotals(updatedRecord, orderTx);
            return sendJson(res, 200, {
              ok: true,
              transaction: updated,
              record: updatedRecord,
              timeline: totals.timeline,
              totalPaid: totals.totalPaid,
              totalRefunded: totals.totalRefunded,
              netReceived: totals.netReceived,
              message: '已更新流水',
            });
          }

          if (method === 'DELETE') {
            const removed = await store.deleteTransaction(txId);
            if (!removed) {
              return sendJson(res, 404, { ok: false, message: '未找到该条流水。' });
            }
            return sendJson(res, 200, { ok: true, id: txId, message: '已删除该条流水' });
          }
        }

        return sendJson(res, 404, { ok: false, message: '未知接口路径' });
      }

      const screenshotMatch = /^\/uploads\/screenshots\/(.+)$/.exec(pathname);
      if (screenshotMatch && (method === 'GET' || method === 'HEAD')) {
        const dynamicAdmins = await safeListDynamicAdmins();
        const session = auth.getSessionFromRequest(req, dynamicAdmins);
        if (!session) {
          return sendJson(res, 401, { ok: false, message: '请先登录管理员账号。' });
        }
        const filePath = screenshotStore.resolveFile(screenshotMatch[1]);
        if (!filePath) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const data = fs.readFileSync(filePath);
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        res.end(method === 'HEAD' ? undefined : data);
        return;
      }

      // --- Static Assets ---
      if (method === 'GET' || method === 'HEAD') {
        return serveStaticFile(req, res, pathname);
      }

      res.writeHead(405);
      res.end('Method Not Allowed');
    } catch (err) {
      const status = err.statusCode || 500;
      if (status !== 409) {
        console.error('[GoodSir Server Error]', err);
      }
      const payload = {
        ok: false,
        message: err.message || '服务器错误，请稍后重试。',
      };
      if (err.code) payload.code = err.code;
      if (err.currentRecord) payload.currentRecord = err.currentRecord;
      sendJson(res, status, payload);
    }
  });

  return { server, auth, store };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3456);
  const { server, auth, store } = createApp();
  server.listen(port, () => {
    const status = store.getStatus();
    const adminNames = auth.envAccounts.map((a) => a.username).join(', ');
    console.log('');
    console.log('🎩 ===============================================');
    console.log('   GoodSir Tracker · 好先生 已启动');
    console.log(`   访问地址: http://localhost:${port}`);
    console.log(`   存储模式: ${status.label}`);
    console.log(`   内置管理员: ${adminNames}`);
    console.log('🎩 ===============================================');
    console.log('');
  });
}

module.exports = { createApp };
