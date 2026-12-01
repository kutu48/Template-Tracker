/*
 * CNC Template Tracker — Smart Incremental Delta Sync & Data Saver Engine (Offline-First)
 * - Hanya mengunduh data terbaru (since=lastSyncAt + clientRev + knownVersions).
 * - Data yang tidak berubah atau baru saja diunggah oleh perangkat ini TIDAK diunduh ulang.
 * - Gambar sketch di-cache lokal dan memakai pengecekan kondisional (sinceUpdatedAt -> notModified).
 * - Otomatis hemat kuota di jaringan seluler / Android Data Saver & berhenti polling saat layar mati/background.
 * Transport: HTTP POST Content-Type: text/plain;charset=utf-8 (tanpa OpenSheet, tanpa JSONP, tanpa no-cors).
 */
(function (global) {
  'use strict';

  var syncInFlight = null;
  var syncTimer = null;
  var listeners = [];
  var unchangedStreak = 0;
  var lastDeltaAttemptMs = 0;

  var state = {
    online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
    syncing: false,
    pendingCount: 0,
    errorCount: 0,
    lastSyncAt: '',
    lastError: '',
    authExpired: false,
    metered: false,
    dataSaverActive: false,
    transport: 'unknown',
    lastPullBytes: 0,
    sessionBytesRx: 0,
    lastPulledCount: 0,
    lastUnchanged: false
  };

  function emitState() {
    var snap = Object.assign({}, state);
    listeners.forEach(function (fn) {
      try { fn(snap); } catch (e) {}
    });
  }

  function subscribe(fn) {
    if (typeof fn === 'function') listeners.push(fn);
    emitState();
    return function () {
      listeners = listeners.filter(function (x) { return x !== fn; });
    };
  }

  function isOnline() {
    return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  }

  function byteLen(str) {
    var s = String(str || '');
    if (typeof Blob === 'function') {
      try { return new Blob([s]).size; } catch (e) {}
    }
    return s.length;
  }

  function formatBytes(bytes) {
    var n = Math.max(0, Number(bytes || 0));
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (Math.round((n / 1024) * 10) / 10) + ' KB';
    return (Math.round((n / (1024 * 1024)) * 100) / 100) + ' MB';
  }

  function detectNetworkProfile(dataSaverPref) {
    var pref = String(dataSaverPref || 'auto').toLowerCase();
    var metered = false;
    var osDataSaver = false;
    var transport = 'unknown';

    // 1. Cek bridge native Android APK (ConnectivityManager)
    if (global.Android && typeof global.Android.getNetworkInfoJson === 'function') {
      try {
        var raw = global.Android.getNetworkInfoJson();
        if (raw) {
          var info = JSON.parse(raw);
          metered = !!info.metered;
          osDataSaver = !!info.dataSaver;
          transport = String(info.transport || 'unknown');
        }
      } catch (e) {}
    }

    // 2. Fallback / tambahan Network Information API browser
    var conn = typeof navigator !== 'undefined' ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
    if (conn) {
      if (conn.saveData === true) osDataSaver = true;
      var eff = String(conn.effectiveType || '').toLowerCase();
      var ctype = String(conn.type || '').toLowerCase();
      if (ctype === 'cellular' || eff === 'slow-2g' || eff === '2g' || eff === '3g') {
        metered = true;
        if (transport === 'unknown') transport = ctype || eff;
      } else if (ctype === 'wifi' && transport === 'unknown') {
        transport = 'wifi';
      }
    }

    var saverActive = pref === 'on' ? true : (pref === 'off' ? false : (osDataSaver || metered));
    state.metered = metered;
    state.dataSaverActive = saverActive;
    state.transport = transport;
    return { metered: metered, osDataSaver: osDataSaver, dataSaverActive: saverActive, transport: transport };
  }

  function validateApiUrl(url) {
    var v = String(url || '').trim().replace(/\/+$/, '');
    if (!v) throw new Error('URL Web App Apps Script belum diatur. Buka Pengaturan Server.');
    if (!/^https?:\/\//i.test(v)) throw new Error('URL Apps Script harus diawali https://.');
    if (v.indexOf('script.google.com') >= 0 && v.slice(-5) !== '/exec') {
      throw new Error('URL Apps Script harus URL Web App lengkap yang berakhiran /exec.');
    }
    return v;
  }

  function postApi(action, payload, opts) {
    opts = opts || {};
    return Promise.all([
      global.CNCDB.getEffectiveConfig(),
      opts.skipAuth ? Promise.resolve(null) : global.CNCDB.loadSession()
    ]).then(function (pair) {
      var cfg = pair[0];
      var sess = pair[1];
      detectNetworkProfile(cfg.dataSaverMode);
      var apiUrl = validateApiUrl(opts.apiUrl || cfg.apiUrl);
      var token = opts.token !== undefined ? opts.token : (sess ? (sess.token || sess.sessionToken || '') : '');
      var body = JSON.stringify({
        action: String(action),
        token: token,
        payload: payload || {}
      });

      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timeoutMs = opts.timeoutMs || 30000;
      var timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs) : null;

      return fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: body,
        cache: 'no-store',
        redirect: 'follow',
        signal: controller ? controller.signal : undefined
      }).then(function (res) {
        if (timer) clearTimeout(timer);
        return res.text().then(function (text) {
          var rxBytes = byteLen(text);
          state.sessionBytesRx += rxBytes;
          if (res.status === 404) {
            throw new Error('HTTP 404: URL Web App Apps Script salah/terpotong. Cek Pengaturan Server.');
          }
          var data;
          try {
            data = JSON.parse(text);
          } catch (e) {
            var preview = String(text || '').slice(0, 260).replace(/\s+/g, ' ').trim();
            var isHtml = /^<!doctype html|^<html|<title>|accounts\.google\.com|ServiceLogin/i.test(preview);
            throw new Error(isHtml
              ? 'Server mengembalikan HTML, bukan JSON. Pastikan Deploy Apps Script > Web app > Execute as Me & Who has access: Anyone.'
              : ('Respons server bukan JSON (HTTP ' + res.status + '): ' + (preview || '(kosong)')));
          }
          if (data && typeof data === 'object') data._rxBytes = rxBytes;
          if (data.authError) {
            state.authExpired = true;
            state.lastError = data.message || 'Sesi kedaluwarsa';
            emitState();
            var authErr = new Error(data.message || 'Sesi kedaluwarsa. Silakan login ulang.');
            authErr.authError = true;
            throw authErr;
          }
          if (!data.ok) {
            var err = new Error(data.message || ('Request gagal: ' + action));
            err.retryable = data.retryable === true;
            err.duplicate = !!data.duplicate;
            err.response = data;
            throw err;
          }
          state.authExpired = false;
          return data;
        });
      }, function (netErr) {
        if (timer) clearTimeout(timer);
        var e = new Error(netErr && netErr.name === 'AbortError' ? 'Timeout koneksi ke server Apps Script.' : ('Gagal menghubungi server: ' + (netErr && netErr.message ? netErr.message : netErr)));
        e.networkError = true;
        e.retryable = true;
        throw e;
      });
    });
  }

  function refreshOutboxCounters() {
    return Promise.all([
      global.CNCDB.getOutbox(),
      global.CNCDB.getMeta('lastSyncAt', ''),
      global.CNCDB.getEffectiveConfig()
    ]).then(function (res) {
      var ops = res[0] || [];
      var lastSyncAt = res[1] || '';
      var cfg = res[2] || {};
      detectNetworkProfile(cfg.dataSaverMode);
      state.online = isOnline();
      state.pendingCount = ops.filter(function (o) { return o.status !== 'error'; }).length;
      state.errorCount = ops.filter(function (o) { return o.status === 'error'; }).length;
      state.lastSyncAt = lastSyncAt;
      emitState();
      return { ops: ops, pendingCount: state.pendingCount, errorCount: state.errorCount, lastSyncAt: lastSyncAt };
    });
  }

  // Catat versi record yg baru saja diterapkan dari hasil pushOutbox agar pullDelta TIDAK mengunduh ulang echo-nya
  function recordKnownFromOpResult(res, knownMap) {
    if (!res || !knownMap) return;
    function putVer(prefix, key, ver) {
      if (key && ver) knownMap[prefix + ':' + key] = String(ver);
    }
    if (res.template && res.template.id) {
      putVer('TPL', res.template.id, res.template.updatedAt || res.template.createdAt);
    }
    if (Array.isArray(res.templates)) {
      res.templates.forEach(function (t) {
        if (t && t.id) putVer('TPL', t.id, t.updatedAt || t.createdAt);
      });
    }
    if (res.partsByTemplate && typeof res.partsByTemplate === 'object') {
      Object.keys(res.partsByTemplate).forEach(function (tid) {
        var list = res.partsByTemplate[tid];
        if (Array.isArray(list)) {
          list.forEach(function (p) { if (p && p.partId) putVer('PRT', p.partId, p.updatedAt || p.createdAt); });
        }
      });
    } else if (Array.isArray(res.parts)) {
      res.parts.forEach(function (p) { if (p && p.partId) putVer('PRT', p.partId, p.updatedAt || p.createdAt); });
    }
    if (res.storage && res.storage.code) {
      putVer('STO', String(res.storage.code).toUpperCase(), res.storage.updatedAt || res.storage.createdAt);
    }
    if (res.movement && res.movement.id) {
      putVer('MOV', res.movement.id, '1');
    }
    if (Array.isArray(res.movements)) {
      res.movements.forEach(function (m) { if (m && m.id) putVer('MOV', m.id, '1'); });
    }
    if (res.acrylic && res.acrylic.id) {
      putVer('ACR', res.acrylic.id, res.acrylic.updatedAt || res.acrylic.createdAt);
    }
    if (res.acrylicLog && res.acrylicLog.id) {
      putVer('ACRLOG', res.acrylicLog.id, '1');
    }
    if (Array.isArray(res.templateCts)) {
      res.templateCts.forEach(function (c) {
        if (c && c.id) putVer('TCT', c.id, c.updatedAt || c.printedAt);
      });
    }
  }

  function applyOpResultLocally(res, knownMap) {
    recordKnownFromOpResult(res, knownMap);
    var tasks = [];
    if (res.template && res.template.id) {
      tasks.push(global.CNCDB.getOne('templates', res.template.id).then(function (cur) {
        return global.CNCDB.putOne('templates', Object.assign({}, cur || {}, res.template));
      }));
    }
    if (Array.isArray(res.templates) && res.templates.length) {
      res.templates.forEach(function (tpl) {
        if (!tpl || !tpl.id) return;
        tasks.push(global.CNCDB.getOne('templates', tpl.id).then(function (cur) {
          return global.CNCDB.putOne('templates', Object.assign({}, cur || {}, tpl));
        }));
      });
    }
    if (res.partsByTemplate && typeof res.partsByTemplate === 'object') {
      Object.keys(res.partsByTemplate).forEach(function (tid) {
        var list = res.partsByTemplate[tid];
        if (Array.isArray(list) && list.length) tasks.push(global.CNCDB.putMany('parts', list));
      });
    } else if (Array.isArray(res.parts) && res.parts.length) {
      tasks.push(global.CNCDB.putMany('parts', res.parts));
    }
    if (res.storage && res.storage.code) {
      tasks.push(global.CNCDB.putOne('storages', res.storage));
    }
    if (res.movement && res.movement.id) {
      tasks.push(global.CNCDB.putOne('movements', res.movement));
    }
    if (Array.isArray(res.movements) && res.movements.length) {
      tasks.push(global.CNCDB.putMany('movements', res.movements));
    }
    if (res.acrylic && res.acrylic.id) {
      tasks.push(global.CNCDB.putOne('acrylics', res.acrylic));
    }
    if (res.acrylicLog && res.acrylicLog.id) {
      tasks.push(global.CNCDB.putOne('acrylicLogs', res.acrylicLog));
    }
    if (Array.isArray(res.templateCts) && res.templateCts.length) {
      tasks.push(global.CNCDB.putMany('templateCts', res.templateCts));
    }
    return Promise.all(tasks);
  }

  function markOpRetry(op, errMsg) {
    op.retries = (Number(op.retries || 0) + 1);
    var delayMs = Math.min(300000, 5000 * Math.pow(2, Math.min(6, op.retries - 1)));
    op.nextRetryAt = Date.now() + delayMs;
    op.status = 'pending';
    op.lastError = String(errMsg || 'Gagal kirim, menunggu coba ulang');
    return global.CNCDB.updateOutboxOp(op);
  }

  function markOpError(op, errMsg) {
    op.status = 'error';
    op.lastError = String(errMsg || 'Ditolak server');
    return global.CNCDB.updateOutboxOp(op);
  }

  function pushOutboxOps(force) {
    var justPushedVersions = {};
    return global.CNCDB.getOutbox().then(function (ops) {
      var now = Date.now();
      var ready = ops.filter(function (o) {
        return o.status !== 'error' && (force || !o.nextRetryAt || o.nextRetryAt <= now);
      });
      if (!ready.length) return { pushed: 0, failed: 0, knownVersions: justPushedVersions };

      var pushed = 0;
      var failed = 0;
      var regularOps = ready.filter(function (o) { return o.type !== 'uploadSketch'; });
      var sketchOps = ready.filter(function (o) { return o.type === 'uploadSketch'; });

      var chain = Promise.resolve();
      for (var i = 0; i < regularOps.length; i += 20) {
        (function (batch) {
          chain = chain.then(function () {
            return postApi('pushOutbox', {
              ops: batch.map(function (o) { return { opId: o.opId, type: o.type, payload: o.payload }; })
            }, { timeoutMs: 45000 }).then(function (res) {
              var results = Array.isArray(res.results) ? res.results : [];
              var byId = new Map();
              results.forEach(function (r) { if (r && r.opId) byId.set(r.opId, r); });

              var postTasks = batch.map(function (op) {
                var r = byId.get(op.opId);
                if (!r) return markOpRetry(op, 'Respons batch tidak memuat opId');
                if (r.ok || r.status === 'applied' || r.status === 'stale' || r.duplicateOp || r.duplicateRequest) {
                  pushed++;
                  return applyOpResultLocally(r, justPushedVersions).then(function () {
                    return global.CNCDB.removeOutboxOp(op.opId);
                  });
                }
                failed++;
                if (r.retryable === false) {
                  return markOpError(op, r.message);
                }
                return markOpRetry(op, r.message);
              });
              return Promise.all(postTasks);
            }, function (err) {
              if (err && err.authError) throw err;
              failed += batch.length;
              return Promise.all(batch.map(function (op) { return markOpRetry(op, err.message); }));
            });
          });
        })(regularOps.slice(i, i + 20));
      }

      sketchOps.forEach(function (op) {
        chain = chain.then(function () {
          var tid = String((op.payload && (op.payload.templateId || op.payload.id)) || '');
          return global.CNCDB.getSketchLocal(tid).then(function (localImgs) {
            var sketches = (localImgs && localImgs.length) ? localImgs : (op.payload && op.payload.sketches ? op.payload.sketches : []);
            if (!sketches.length) {
              return global.CNCDB.removeOutboxOp(op.opId);
            }
            return postApi('uploadSketch', { templateId: tid, sketches: sketches }, { timeoutMs: 60000 }).then(function (upRes) {
              pushed++;
              return global.CNCDB.saveSketchLocal(tid, sketches, {
                synced: true,
                updatedAt: (upRes && upRes.updatedAt) ? upRes.updatedAt : global.CNCDB.nowIso()
              }).then(function () {
                return global.CNCDB.removeOutboxOp(op.opId);
              });
            }, function (err) {
              if (err && err.authError) throw err;
              failed++;
              if (err && err.retryable === false) return markOpError(op, err.message);
              return markOpRetry(op, err.message);
            });
          });
        });
      });

      return chain.then(function () { return { pushed: pushed, failed: failed, knownVersions: justPushedVersions }; });
    });
  }

  // Format ringkas { cols, rows } -> array objek (kompatibel dengan format lama array objek)
  function unpackCompactData(data) {
    var out = {};
    Object.keys(data || {}).forEach(function (k) {
      var t = data[k];
      if (t && !Array.isArray(t) && Array.isArray(t.cols) && Array.isArray(t.rows)) {
        out[k] = t.rows.map(function (r) {
          var o = {};
          for (var i = 0; i < t.cols.length; i++) o[t.cols[i]] = r[i];
          return o;
        });
      } else out[k] = t;
    });
    return out;
  }

  function sumMergedCounts(m) {
    if (!m) return 0;
    return (m.storages || 0) + (m.templates || 0) + (m.parts || 0) + (m.movements || 0) + (m.acrylics || 0) + (m.acrylicLogs || 0) + (m.templateCts || 0);
  }

  function pullDelta(full, justPushedVersions) {
    return Promise.all([
      full ? Promise.resolve('') : global.CNCDB.getMeta('lastSyncAt', ''),
      full ? Promise.resolve('') : global.CNCDB.getMeta('lastSyncRev', ''),
      global.CNCDB.getOutbox()
    ]).then(function (triple) {
      var since = triple[0] || '';
      var clientRev = triple[1] || '';
      var remainingOutbox = triple[2] || [];

      // Jika belum punya watermark since tetapi DB lokal sudah berisi data (misal habis import / migrasi),
      // kirim daftar versi lokal agar baris yang tidak berubah TIDAK diunduh ulang!
      var knownPrep = (!full && !since && typeof global.CNCDB.buildKnownVersionsMap === 'function')
        ? global.CNCDB.buildKnownVersionsMap(4000).then(function (res) { return res.map || {}; })
        : Promise.resolve({});

      return knownPrep.then(function (localKnown) {
        var knownVersions = Object.assign({}, localKnown, justPushedVersions || {});
        var hasKnown = Object.keys(knownVersions).length > 0;
        var reqPayload = {
          since: since,
          compact: true,
          limitHistory: since ? undefined : 500,
          clientRev: hasKnown ? '' : clientRev,
          knownVersions: hasKnown ? knownVersions : undefined
        };

        lastDeltaAttemptMs = Date.now();
        // Cold start: ambil bootstrap ringan dulu (beberapa KB) agar dashboard cepat tampil, lalu sync penuh.
        var bootPrep = since ? Promise.resolve() : postApi('bootstrapInit', {}, { timeoutMs: 20000 }).then(function (b) {
          state.bootstrap = { kpi: b.kpi, tree: b.tree, rev: b.rev };
          return global.CNCDB.mergeServerDelta(unpackCompactData(b.data || {}), remainingOutbox).then(function () { emitState(); });
        }).catch(function () {});
        return bootPrep.then(function () { return postApi('syncDelta', reqPayload, { timeoutMs: 45000 }).then(function (res) {
          var rxBytes = Number(res._rxBytes || 0);
          state.lastPullBytes = rxBytes;
          var nextSyncAt = res.serverTime || global.CNCDB.nowIso();
          var nextRev = String(res.rev || clientRev || '');

          // Fast-path: tidak ada data berubah di server -> hemat CPU, disk, & baterai!
          if (res.unchanged === true) {
            unchangedStreak = Math.min(10, unchangedStreak + 1);
            state.lastPulledCount = 0;
            state.lastUnchanged = true;
            var metaTasks = [global.CNCDB.setMeta('lastSyncAt', nextSyncAt)];
            if (nextRev) metaTasks.push(global.CNCDB.setMeta('lastSyncRev', nextRev));
            return Promise.all(metaTasks).then(function () {
              return {
                merged: { storages: 0, templates: 0, parts: 0, movements: 0, acrylics: 0, acrylicLogs: 0, templateCts: 0 },
                pulledCount: 0,
                unchanged: true,
                rxBytes: rxBytes,
                serverTime: nextSyncAt,
                fullSync: false
              };
            });
          }

          return global.CNCDB.mergeServerDelta(unpackCompactData(res.data || {}), remainingOutbox).then(function (merged) {
            var pulledCount = sumMergedCounts(merged);
            if (pulledCount === 0) unchangedStreak = Math.min(10, unchangedStreak + 1);
            else unchangedStreak = 0;
            state.lastPulledCount = pulledCount;
            state.lastUnchanged = pulledCount === 0;

            var saveMeta = [global.CNCDB.setMeta('lastSyncAt', nextSyncAt)];
            if (nextRev) saveMeta.push(global.CNCDB.setMeta('lastSyncRev', nextRev));
            return Promise.all(saveMeta).then(function () {
              return {
                merged: merged,
                pulledCount: pulledCount,
                unchanged: pulledCount === 0,
                rxBytes: rxBytes,
                serverTime: nextSyncAt,
                fullSync: !!res.fullSync
              };
            });
          });
        });
        });
      });
    });
  }

  function syncNow(opts) {
    opts = opts || {};
    if (syncInFlight) return syncInFlight;
    if (!isOnline()) {
      state.online = false;
      emitState();
      return Promise.resolve({ ok: false, offline: true, message: 'Perangkat sedang offline. Data tetap tersimpan di lokal.' });
    }

    syncInFlight = Promise.all([
      global.CNCDB.getEffectiveConfig(),
      global.CNCDB.loadSession(),
      global.CNCDB.getOutbox()
    ]).then(function (triple) {
      var cfg = triple[0];
      var sess = triple[1];
      var pendingOps = (triple[2] || []).filter(function (o) { return o.status !== 'error'; });
      var netProf = detectNetworkProfile(cfg.dataSaverMode);

      if (!cfg.apiUrl) {
        return { ok: false, skipped: true, message: 'URL Apps Script belum diatur.' };
      }
      if (!sess || !(sess.token || sess.sessionToken)) {
        return { ok: false, skipped: true, message: 'Belum login ke server.' };
      }

      // Saat polling otomatis (silent & bukan force) dan tidak ada antrean lokal:
      // 1) Jangan pernah polling saat aplikasi di background / layar HP mati
      // 2) Jika Mode Hemat Data aktif, lewati polling idle otomatis (sync hanya jalan saat ada input baru atau klik Sync manual)
      // 3) Cooldown 20 detik agar perpindahan halaman tidak memicu request berulang
      if (opts.silent && !opts.force && !opts.full && pendingOps.length === 0) {
        if (typeof document !== 'undefined' && document.hidden) {
          return { ok: true, skipped: true, unchanged: true, pushed: 0, pulledCount: 0, message: 'Background hemat data aktif.' };
        }
        if (netProf.dataSaverActive && opts.autoPoll) {
          return { ok: true, skipped: true, unchanged: true, pushed: 0, pulledCount: 0, message: 'Mode Hemat Data: lewati polling idle.' };
        }
        if (lastDeltaAttemptMs && (Date.now() - lastDeltaAttemptMs) < 20000) {
          return { ok: true, skipped: true, unchanged: true, pushed: 0, pulledCount: 0, message: 'Data baru saja diperiksa.' };
        }
      }

      state.syncing = true;
      state.lastError = '';
      emitState();

      return pushOutboxOps(!!opts.force).then(function (pushRes) {
        return pullDelta(!!opts.full, pushRes.knownVersions).then(function (pullRes) {
          if (pushRes.pushed > 0 || pullRes.pulledCount > 0) {
            global.CNCDB.scheduleAutoBackup();
          }
          return {
            ok: true,
            pushed: pushRes.pushed,
            failed: pushRes.failed,
            merged: pullRes.merged,
            pulledCount: pullRes.pulledCount,
            unchanged: pullRes.unchanged,
            rxBytes: pullRes.rxBytes,
            fullSync: pullRes.fullSync,
            serverTime: pullRes.serverTime
          };
        });
      });
    }).catch(function (err) {
      state.lastError = err && err.message ? err.message : String(err);
      return { ok: false, error: state.lastError, authError: !!(err && err.authError) };
    }).finally(function () {
      state.syncing = false;
      syncInFlight = null;
      refreshOutboxCounters();
    });

    return syncInFlight;
  }

  function enqueueAndSync(type, payload) {
    unchangedStreak = 0;
    return global.CNCDB.enqueueOutbox(type, payload).then(function (op) {
      return refreshOutboxCounters().then(function () {
        if (isOnline()) {
          setTimeout(function () { syncNow({ silent: true }); }, 120);
        }
        return op;
      });
    });
  }

  function retryAllFailedOutbox() {
    return global.CNCDB.getOutbox().then(function (ops) {
      var tasks = ops.map(function (o) {
        o.status = 'pending';
        o.nextRetryAt = 0;
        o.lastError = '';
        return global.CNCDB.updateOutboxOp(o);
      });
      return Promise.all(tasks);
    }).then(function () {
      return refreshOutboxCounters().then(function () {
        return syncNow({ force: true });
      });
    });
  }

  // Unduh gambar sketch secara hemat kuota:
  // - Jika sudah di-cache lokal dan server tidak memiliki versi lebih baru (expectedUpdatedAt), 0 byte diunduh.
  // - Jika perlu cek ke server, kirim sinceUpdatedAt -> server balas notModified (~95 byte) bila gambar sama!
  function fetchSketch(templateId, expectedUpdatedAt) {
    var tid = String(templateId || '').trim();
    if (!tid) return Promise.resolve([]);
    var getMetaFn = typeof global.CNCDB.getSketchMetaLocal === 'function'
      ? global.CNCDB.getSketchMetaLocal(tid)
      : Promise.resolve(null);

    return Promise.all([
      global.CNCDB.getSketchLocal(tid),
      getMetaFn
    ]).then(function (pair) {
      var cached = pair[0] || [];
      var meta = pair[1];
      var hasCached = cached.length > 0;

      if (hasCached) {
        if (!isOnline()) return cached;
        var localMs = meta && meta.updatedAt ? global.CNCDB.parseMs(meta.updatedAt) : 0;
        var serverMs = expectedUpdatedAt ? global.CNCDB.parseMs(expectedUpdatedAt) : 0;
        // Jika sketch di server tidak lebih baru dari cache lokal -> pakai cache lokal langsung (0 byte internet!)
        if (!serverMs || (localMs > 0 && localMs >= serverMs)) {
          return cached;
        }
      } else if (!isOnline()) {
        throw new Error('Perangkat offline dan sketch ini belum pernah di-cache di perangkat.');
      }

      var req = { templateId: tid };
      if (hasCached && meta && meta.updatedAt) {
        req.sinceUpdatedAt = meta.updatedAt;
      }

      return postApi('getSketch', req, { timeoutMs: 45000 }).then(function (res) {
        if (res && res.notModified && hasCached) {
          if (res.updatedAt && typeof global.CNCDB.touchSketchUpdatedAt === 'function') {
            global.CNCDB.touchSketchUpdatedAt(tid, res.updatedAt);
          }
          return cached;
        }
        var list = Array.isArray(res.sketches) && res.sketches.length ? res.sketches : (res.sketch ? [res.sketch] : []);
        if (!list.length) return hasCached ? cached : [];
        return global.CNCDB.saveSketchLocal(tid, list, {
          synced: true,
          updatedAt: res.updatedAt || global.CNCDB.nowIso()
        }).then(function () { return list; });
      });
    });
  }

  function scheduleNextAutoTick(baseMs) {
    stopAutoSync();
    // Adaptive backoff saat tidak ada perubahan berturut-turut: 1x -> 2x -> 3x (maks 300 dtk)
    var factor = unchangedStreak >= 4 ? 3 : (unchangedStreak >= 2 ? 2 : 1);
    var wait = Math.min(300000, Math.max(20000, baseMs * factor));
    syncTimer = setTimeout(function () {
      syncTimer = null;
      var run = (isOnline() && !(typeof document !== 'undefined' && document.hidden))
        ? syncNow({ silent: true, autoPoll: true })
        : Promise.resolve();
      Promise.resolve(run).finally(function () {
        scheduleNextAutoTick(baseMs);
      });
    }, wait);
  }

  function startAutoSync(intervalMs) {
    var ms = Math.max(20000, Number(intervalMs || (global.CNC_CONFIG && global.CNC_CONFIG.syncIntervalMs) || 60000));
    scheduleNextAutoTick(ms);
  }

  function stopAutoSync() {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
  }

  if (typeof global.addEventListener === 'function') {
    global.addEventListener('online', function () {
      state.online = true;
      emitState();
      setTimeout(function () { syncNow({ silent: true }); }, 400);
    });
    global.addEventListener('offline', function () {
      state.online = false;
      emitState();
    });
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && isOnline()) {
        // Saat aplikasi dibuka kembali ke layar depan, cek update terbaru dengan cooldown hemat data
        setTimeout(function () { syncNow({ silent: true }); }, 350);
      }
    });
  }

  global.CNCSync = {
    getState: function () { return Object.assign({}, state); },
    subscribe: subscribe,
    isOnline: isOnline,
    formatBytes: formatBytes,
    detectNetworkProfile: detectNetworkProfile,
    validateApiUrl: validateApiUrl,
    postApi: postApi,
    refreshOutboxCounters: refreshOutboxCounters,
    syncNow: syncNow,
    enqueueAndSync: enqueueAndSync,
    retryAllFailedOutbox: retryAllFailedOutbox,
    fetchSketch: fetchSketch,
    queryPage: function (payload) {
      return postApi('queryPage', payload || {}, { timeoutMs: 30000 }).then(function (res) {
        res.rows = unpackCompactData({ t: res.table }).t || [];
        return res;
      });
    },
    getTemplateDetail: function (templateId) { return postApi('getTemplateDetail', { templateId: templateId }, { timeoutMs: 30000 }); },
    startAutoSync: startAutoSync,
    stopAutoSync: stopAutoSync
  };
})(window);
