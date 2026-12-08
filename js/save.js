(() => {
  const PRIMARY_KEY = 'petMathPermanent';
  const BACKUP_KEY = 'petMathPermanentBackup';
  const DAILY_BACKUP_KEY = 'petMathDailyBackup';
  const CURRENT_VERSION = 13;
  const LEGACY_KEYS = ['petMathV10', 'petMathV8', 'petMathV5'];

  // MQ-007 import safety limits.
  const MAX_IMPORT_BYTES = 1024 * 1024;   // a real save is a few KB; 1 MiB leaves ample room and keeps 3 localStorage copies far below quota
  const MAX_JSON_DEPTH = 10;              // real exports nest 4 levels
  const MAX_NUMBER = 1e9;                 // absurd magnitudes are rejected on import
  const MAX_TIMESTAMP = 1e14;
  const MAX_EXTRA_NODES = 2000;           // budget for unknown (forward-compatible) fields
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const RECOGNIZED_KEYS = ['coins', 'pet', 'pets', 'correct', 'grade', 'inventory', 'daily', 'login', 'player',
    'ability', 'typeStats', 'recent', 'chest', 'combo', 'hearts', 'rareEggs', 'legendaryEggs'];
  const REQUIRED_CURRENT_KEYS = ['coins', 'pet', 'pets'];
  const CLAIM_KEYS = ['claimed_answered', 'claimed_correct', 'claimed_feeds'];

  function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
  function isPlain(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

  // Iterative nesting check (no recursion, so it cannot overflow on hostile input).
  function jsonDepthExceeds(text, limit) {
    let depth = 0, inString = false, escaped = false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true;
        else if (c === 34) inString = false;
        continue;
      }
      if (c === 34) inString = true;
      else if (c === 91 || c === 123) { if (++depth > limit) return true; }
      else if (c === 93 || c === 125) depth--;
    }
    return false;
  }

  // strict=true (user import): a wrongly typed field rejects the whole file, nothing is applied.
  // strict=false (local/legacy load): repair ordinary fields, but never silently truncate an exhausted extras budget.
  function makeCtx(options, version) {
    const o = options || {};
    return {
      strict: !!o.strict,
      protectLocal: !!o.protectLocal,
      legacy: !o.strict || !(version >= 13),   // legacy saves may hold numeric strings (old migrate used Number())
      typeIds: Array.isArray(o.typeIds) ? o.typeIds : null,
      warnings: Array.isArray(o.warnings) ? o.warnings : [],
      budget: MAX_EXTRA_NODES,
      now: Date.now()
    };
  }
  // Local persistence must not silently replace explicitly invalid durable progress.
  function criticalLocal(ctx, path) {
    return ctx.protectLocal && /^(coins|correct|combo|hearts|rareEggs|legendaryEggs|pet|pets|inventory|daily|login|chest|typeStats|recent)(\.|\[|$)/.test(path);
  }
  function localError(path, message) {
    const error = new Error(`存檔欄位「${path}」${message}`);
    error.code = 'UNSAFE_LOCAL_FIELD';
    throw error;
  }
  function problem(ctx, path, message, fallback) {
    if (criticalLocal(ctx, path)) localError(path, message);
    if (ctx.strict) throw new Error(`欄位「${path}」${message}`);
    ctx.warnings.push(`${path}：${message}`);
    return fallback;
  }
  function num(ctx, value, path, opt) {
    const min = opt.min === undefined ? 0 : opt.min, max = opt.max === undefined ? MAX_NUMBER : opt.max;
    if (value === undefined) return opt.def;
    let n = value;
    if (typeof n === 'string' && ctx.legacy && /^-?\d+(\.\d+)?$/.test(n.trim())) n = Number(n);
    if (typeof n !== 'number' || !Number.isFinite(n)) return problem(ctx, path, '必須是有效數字', opt.def);
    if (ctx.strict && Math.abs(n) > Math.max(MAX_NUMBER, max)) throw new Error(`欄位「${path}」數值超出合理範圍`);
    if (n < min || n > max || (opt.int && !Number.isInteger(n))) {
      if (criticalLocal(ctx, path)) localError(path, '數值不符合安全範圍');
      if (ctx.strict && /^(typeStats|recent)(\.|\[|$)/.test(path)) throw new Error(`欄位「${path}」數值不符合安全範圍`);
    }
    if (n < min) { ctx.warnings.push(`${path}：低於下限，已調整`); n = min; }
    if (n > max) { ctx.warnings.push(`${path}：高於上限，已調整`); n = max; }
    return opt.int ? Math.floor(n) : n;
  }
  function str(ctx, value, path, opt) {
    if (value === undefined) return opt.def;
    if (typeof value !== 'string') return problem(ctx, path, '必須是文字', opt.def);
    return value.length > opt.max ? value.slice(0, opt.max) : value;
  }
  function bool(ctx, value, path, def) {
    if (value === undefined) return def;
    if (typeof value !== 'boolean') return problem(ctx, path, '必須是 true 或 false', def);
    return value;
  }
  function obj(ctx, value, path) {
    if (value === undefined) return {};
    if (!isPlain(value)) return problem(ctx, path, '必須是物件', {});
    return value;
  }
  function dateKeyField(ctx, value, path, today) {
    if (value === undefined || value === '') return '';
    if (typeof value !== 'string' || !validDateKey(value)) {
      if (criticalLocal(ctx, path)) localError(path, '日期格式異常');
      ctx.warnings.push(`${path}：日期無法辨識，已視為未設定`);   // legacy formats are repaired by migrate, never rejected
      return '';
    }
    if (ctx.strict && value > new Date(Date.parse(today + 'T00:00:00Z') + 7 * 86400000).toISOString().slice(0, 10)) {
      ctx.warnings.push(`${path}：日期遠超過今天，已視為未設定`);
      return '';
    }
    return value;
  }
  // Copy unknown (forward-compatible) fields without ever touching __proto__/constructor/prototype.
  function safeCopy(ctx, value, depth) {
    // R7-CL-003: every copied value, including primitive leaves, consumes one shared node.
    if (ctx.budget <= 0) {
      const error = new Error(`未知欄位節點超出上限（${MAX_EXTRA_NODES}）`);
      error.code = 'EXTRA_NODE_LIMIT';
      throw error;
    }
    ctx.budget--;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (depth > 4) {
      const error = new Error('未知欄位巢狀層數超出安全上限');
      error.code = 'EXTRA_DEPTH_LIMIT';
      throw error;
    }
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        const v = safeCopy(ctx, item, depth + 1);
        if (v !== undefined) out.push(v);
      }
      return out;
    }
    if (isPlain(value)) {
      const out = {};
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        const v = safeCopy(ctx, value[key], depth + 1);
        if (v !== undefined) out[key] = v;
      }
      return out;
    }
    return undefined;
  }
  function copyExtras(ctx, src, dst, known) {
    for (const key of Object.keys(src)) {
      if (known.has(key) || FORBIDDEN_KEYS.has(key)) continue;
      const v = safeCopy(ctx, src[key], 0);
      if (v !== undefined) dst[key] = v;
    }
  }

  // Daily rewards follow Taiwan civil time, independent of device timezone.
  const DAILY_DATE_BASIS = 'taiwan-utc8-v1';
  function todayKey(date = new Date()) {
    return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  }
  function validDateKey(key) {
    if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
    const date = new Date(key + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === key;
  }
  function legacyDailyKey(key, today) {
    if (!validDateKey(key)) return '';
    if (key >= today) return key;
    // A legacy UTC day overlaps the following Taiwan day. Prefer preventing a second reward.
    return new Date(Date.parse(key + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  }
  function refreshDaily(state, today = todayKey()) {
    if (validDateKey(state.daily.date) && state.daily.date >= today) return false;
    // Only reset known daily counters and claims; keep forward-compatible fields.
    CLAIM_KEYS.forEach(key => { delete state.daily[key]; });
    Object.assign(state.daily, {date: today, answered: 0, correct: 0, feeds: 0, maxCombo: 0, gachaUsed: false, teacherResetUsed: false});
    return true;
  }
  function preserveDailyClaims(imported, current) {
    if (current.daily.date > imported.daily.date) imported.daily = clone(current.daily);
    else if (current.daily.date === imported.daily.date) {
      for (const key of ['claimed_answered', 'claimed_correct', 'claimed_feeds', 'gachaUsed', 'teacherResetUsed']) {
        if (current.daily[key]) imported.daily[key] = true;
      }
    }
    if (current.login.lastClaimDate > imported.login.lastClaimDate) imported.login = clone(current.login);
    else if (current.login.lastClaimDate && current.login.lastClaimDate === imported.login.lastClaimDate) {
      imported.login.streak = Math.max(current.login.streak || 0, imported.login.streak || 0);
    }
    return imported;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function safeParse(raw) {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  // Builds a fresh, fully typed state from untrusted data. Output never aliases the input object.
  function sanitizeState(saved, defaults, ctx, today) {
    const src = isPlain(saved) ? saved : {};
    const out = {};
    const petIds = Object.keys(defaults.pets), foodIds = Object.keys(defaults.inventory);
    const knownTop = new Set(Object.keys(defaults).concat(['storageVersion', 'updatedAt', 'dailyDateBasis']));
    copyExtras(ctx, src, out, knownTop);

    const sp = obj(ctx, src.player, 'player');
    out.player = {
      name: str(ctx, sp.name, 'player.name', {max: 16, def: defaults.player.name}),
      createdAt: str(ctx, sp.createdAt, 'player.createdAt', {max: 64, def: defaults.player.createdAt}),
      updatedAt: str(ctx, sp.updatedAt, 'player.updatedAt', {max: 64, def: defaults.player.updatedAt})
    };
    copyExtras(ctx, sp, out.player, new Set(['name', 'createdAt', 'updatedAt']));

    let pet = src.pet;
    if (pet === undefined) pet = defaults.pet;
    else if (typeof pet !== 'string' || !has(defaults.pets, pet)) pet = problem(ctx, 'pet', '不是有效的萌寵識別碼', defaults.pet);
    out.pet = pet;

    out.grade = num(ctx, (ctx.strict ? src.grade : src.grade || undefined), 'grade', {min: 1, max: 8, int: true, def: defaults.grade});
    out.coins = num(ctx, src.coins, 'coins', {int: true, def: defaults.coins});
    out.correct = num(ctx, src.correct, 'correct', {int: true, def: 0});
    out.combo = num(ctx, src.combo, 'combo', {int: true, def: 0});
    out.ability = Math.round(num(ctx, (ctx.strict ? src.ability : src.ability || undefined), 'ability', {min: 80, max: 500, def: defaults.ability}));
    out.soundOn = bool(ctx, src.soundOn, 'soundOn', defaults.soundOn);
    out.hearts = num(ctx, src.hearts, 'hearts', {int: true, def: 0});
    out.rareEggs = num(ctx, src.rareEggs, 'rareEggs', {int: true, def: 0});
    out.legendaryEggs = num(ctx, src.legendaryEggs, 'legendaryEggs', {int: true, def: 0});
    out.answer = num(ctx, src.answer, 'answer', {min: -1e12, max: 1e12, def: 0});
    let ts = num(ctx, (ctx.strict ? src.lastHungerUpdate : src.lastHungerUpdate || undefined), 'lastHungerUpdate', {max: MAX_TIMESTAMP, def: ctx.now});
    if (ts <= 0 || ts > ctx.now + 86400000) ts = ctx.now;
    out.lastHungerUpdate = ts;
    let qs = num(ctx, (ctx.strict ? src.questionStartedAt : src.questionStartedAt || undefined), 'questionStartedAt', {max: MAX_TIMESTAMP, def: ctx.now});
    out.questionStartedAt = qs <= 0 || qs > ctx.now + 86400000 ? ctx.now : qs;

    // currentType is transient (a new question is generated right after load/import): repair, never reject.
    let ct = src.currentType;
    if (ct === undefined) ct = defaults.currentType;
    else if (typeof ct !== 'string' || (ctx.typeIds && !ctx.typeIds.includes(ct))) {
      ctx.warnings.push('currentType：不存在的題型識別碼，已重設');
      ct = defaults.currentType;
    }
    out.currentType = ct;

    // recent answers
    out.recent = [];
    if (src.recent !== undefined && !Array.isArray(src.recent)) problem(ctx, 'recent', '必須是陣列', null);
    else if (Array.isArray(src.recent)) {
      src.recent.slice(-20).forEach((item, i) => {
        const path = `recent[${i}]`;
        if (!isPlain(item) || typeof item.correct !== 'boolean') { problem(ctx, path, '格式錯誤', null); return; }
        const time = num(ctx, item.time === undefined ? 1 : item.time, `${path}.time`, {min: 0, max: 86400, def: 1});
        const entry = {correct: item.correct, time};
        if (typeof item.type === 'string') entry.type = item.type.slice(0, 40);
        copyExtras(ctx, item, entry, new Set(['correct', 'time', 'type']));
        out.recent.push(entry);
      });
    }

    // inventory: only existing item ids
    const si = obj(ctx, src.inventory, 'inventory');
    out.inventory = {};
    foodIds.forEach(id => { out.inventory[id] = num(ctx, si[id], `inventory.${id}`, {int: true, def: defaults.inventory[id]}); });
    Object.keys(si).forEach(k => {
      if (!FORBIDDEN_KEYS.has(k) && !foodIds.includes(k)) localError(`inventory.${k}`, '無法安全處理未知道具識別碼');
    });

    // typeStats: only existing question types
    const st = obj(ctx, src.typeStats, 'typeStats');
    out.typeStats = {};
    Object.keys(st).forEach(k => {
      if (FORBIDDEN_KEYS.has(k)) return;
      if (ctx.typeIds && !ctx.typeIds.includes(k)) localError(`typeStats.${k}`, '無法安全處理未知題型識別碼');
      const e = st[k];
      if (!isPlain(e)) { problem(ctx, `typeStats.${k}`, '必須是物件', null); return; }
      const total = num(ctx, e.total, `typeStats.${k}.total`, {int: true, def: 0});
      const correct = num(ctx, e.correct, `typeStats.${k}.correct`, {int: true, def: 0});
      const time = num(ctx, e.time, `typeStats.${k}.time`, {def: 0});
      if (correct > total || total === 0) localError(`typeStats.${k}`, '答題統計不一致或無有效作答，請保留原件');
      const entry = {correct, total, time};
      copyExtras(ctx, e, entry, new Set(['correct', 'total', 'time']));
      out.typeStats[k] = entry;
    });

    // login / chest / daily
    const sl = obj(ctx, src.login, 'login');
    out.login = {
      lastClaimDate: dateKeyField(ctx, sl.lastClaimDate, 'login.lastClaimDate', today),
      streak: num(ctx, sl.streak, 'login.streak', {min: 0, max: 7, int: true, def: 0})
    };
    copyExtras(ctx, sl, out.login, new Set(['lastClaimDate', 'streak']));
    const sc = obj(ctx, src.chest, 'chest');
    out.chest = {
      keys: num(ctx, sc.keys, 'chest.keys', {int: true, def: 0}),
      progress: num(ctx, sc.progress, 'chest.progress', {max: 19, int: true, def: 0}),
      totalOpened: num(ctx, sc.totalOpened, 'chest.totalOpened', {int: true, def: 0})
    };
    copyExtras(ctx, sc, out.chest, new Set(['keys', 'progress', 'totalOpened']));
    const sd = obj(ctx, src.daily, 'daily');
    out.daily = {
      date: dateKeyField(ctx, sd.date, 'daily.date', today),
      answered: num(ctx, sd.answered, 'daily.answered', {int: true, def: 0}),
      correct: num(ctx, sd.correct, 'daily.correct', {int: true, def: 0}),
      feeds: num(ctx, sd.feeds, 'daily.feeds', {int: true, def: 0}),
      maxCombo: num(ctx, sd.maxCombo, 'daily.maxCombo', {int: true, def: 0}),
      gachaUsed: bool(ctx, sd.gachaUsed, 'daily.gachaUsed', false)
    };
    if (sd.teacherResetUsed !== undefined) out.daily.teacherResetUsed = bool(ctx, sd.teacherResetUsed, 'daily.teacherResetUsed', false);
    CLAIM_KEYS.forEach(k => { if (sd[k] !== undefined) out.daily[k] = bool(ctx, sd[k], `daily.${k}`, false); });
    copyExtras(ctx, sd, out.daily, new Set(['date', 'answered', 'correct', 'feeds', 'maxCombo', 'gachaUsed', 'teacherResetUsed'].concat(CLAIM_KEYS)));

    // pets: only existing pet ids
    const spets = obj(ctx, src.pets, 'pets');
    out.pets = {};
    petIds.forEach(id => {
      const p = obj(ctx, spets[id], `pets.${id}`), d = defaults.pets[id], base = `pets.${id}`;
      const rawCorrect = (ctx.strict || ctx.protectLocal ? p.correct !== undefined : p.correct != null) ? p.correct : (id === pet ? src.correct : 0);
      const entry = {
        name: str(ctx, p.name, `${base}.name`, {max: 100, def: d.name}),
        hunger: num(ctx, p.hunger, `${base}.hunger`, {max: 100, def: d.hunger}),
        correct: num(ctx, rawCorrect === undefined ? 0 : rawCorrect, `${base}.correct`, {int: true, def: 0}),
        stagePenalty: num(ctx, p.stagePenalty, `${base}.stagePenalty`, {max: 3, int: true, def: 0}),
        starved: bool(ctx, p.starved, `${base}.starved`, false),
        feedCount: num(ctx, p.feedCount, `${base}.feedCount`, {int: true, def: d.feedCount}),
        favoriteFeedCount: num(ctx, p.favoriteFeedCount, `${base}.favoriteFeedCount`, {int: true, def: d.favoriteFeedCount}),
        interactions: num(ctx, p.interactions, `${base}.interactions`, {int: true, def: 0}),
        lastFedAt: num(ctx, p.lastFedAt, `${base}.lastFedAt`, {max: MAX_TIMESTAMP, def: 0})
      };
      copyExtras(ctx, p, entry, new Set(['name', 'hunger', 'correct', 'stagePenalty', 'starved', 'feedCount', 'favoriteFeedCount', 'interactions', 'lastFedAt']));
      out.pets[id] = entry;
    });
    Object.keys(spets).forEach(k => {
      if (!FORBIDDEN_KEYS.has(k) && !petIds.includes(k)) localError(`pets.${k}`, '無法安全處理未知萌寵識別碼');
    });
    return out;
  }

  function migrate(saved, defaults, todayKey, options) {
    const version = options && options.version !== undefined ? options.version : (saved && saved.storageVersion);
    const ctx = makeCtx(options, version);
    const merged = sanitizeState(saved, defaults, ctx, todayKey);
    merged.storageVersion = CURRENT_VERSION;
    merged.updatedAt = Date.now();

    if (!saved || saved.dailyDateBasis !== DAILY_DATE_BASIS) {
      merged.daily.date = legacyDailyKey(merged.daily.date, todayKey);
      merged.login.lastClaimDate = legacyDailyKey(merged.login.lastClaimDate, todayKey);
    }
    if (!validDateKey(merged.login.lastClaimDate)) merged.login.lastClaimDate = '';
    merged.dailyDateBasis = DAILY_DATE_BASIS;
    refreshDaily(merged, todayKey);
    return merged;
  }

  // R7 central R9: compare the exact bytes of all active save slots, including
  // missing keys. Never adopt another page's state into a live session.
  const ACTIVE_KEYS = [PRIMARY_KEY, BACKUP_KEY, DAILY_BACKUP_KEY];
  let expectedStorage = null, staleStorage = false;
  function readActive() { return new Map(ACTIVE_KEYS.map(key => [key, localStorage.getItem(key)])); }
  function staleError() {
    const error = new Error('存檔已由其他分頁或程式變更。本分頁已停止寫入，請關閉其他分頁並重新載入。');
    error.code = 'STALE_LOCAL_SAVE';
    return error;
  }
  function assertFresh() {
    if (staleStorage) throw staleError();
    const actual = readActive();
    if (!expectedStorage) throw new Error('尚未建立存檔比對基準');
    if (ACTIVE_KEYS.some(key => actual.get(key) !== expectedStorage.get(key))) {
      staleStorage = true;
      // Keep the previous future-version error contract.
      for (const raw of actual.values()) checkLocalVersion(safeParse(raw));
      throw staleError();
    }
    return actual;
  }
  function isStale() { return staleStorage; }
  function writeOwned(key, value) {
    assertFresh();
    let failure;
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (error) { failure = error; }
    // A write can throw after changing storage (fault injection / uncertain
    // completion). Only acknowledge exact intended bytes, never arbitrary data.
    const actual = localStorage.getItem(key);
    if (actual === value) expectedStorage.set(key, value);
    else if (actual !== expectedStorage.get(key) || !failure) {
      staleStorage = true;
      throw staleError();
    }
    if (failure) throw failure;
    assertFresh();
  }

  function writeBackups(state, rotatePrimary = true) {
    const serialized = JSON.stringify(state);
    const current = assertFresh();
    const previous = current.get(PRIMARY_KEY);
    const previousBackup = current.get(BACKUP_KEY);
    const previousDaily = current.get(DAILY_BACKUP_KEY);
    for (const raw of [previous, previousBackup, previousDaily]) checkLocalVersion(safeParse(raw));
    if (rotatePrimary && previous) writeOwned(BACKUP_KEY, previous);
    writeOwned(PRIMARY_KEY, serialized);

    const today = todayKey();
    const daily = safeParse(assertFresh().get(DAILY_BACKUP_KEY));
    if (!daily || daily.backupDate !== today) {
      writeOwned(DAILY_BACKUP_KEY, JSON.stringify({
        backupDate: today,
        storageVersion: CURRENT_VERSION,
        state
      }));
    }
  }

  // A syntactically valid JSON value is not necessarily a usable game save.
  // Keep lenient migration for recognized old saves, but never promote an array,
  // an unrelated object, or a malformed daily wrapper to the primary slot.
  // Version declarations on the wrapper and nested state are both authoritative
  // for rejecting unsupported data. Never let one mask the other.
  function checkVersionDeclarations(parsed, nested) {
    for (const object of new Set([parsed, nested])) {
      if (!isPlain(object) || !has(object, 'storageVersion')) continue;
      const version = object.storageVersion;
      if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
        throw new Error('存檔版本格式錯誤');
      }
      if (version > CURRENT_VERSION) {
        throw new Error(`存檔版本（${version}）比本程式（${CURRENT_VERSION}）新，請先更新程式`);
      }
    }
  }
  function checkLocalVersion(parsed) {
    try { checkVersionDeclarations(parsed, isPlain(parsed) ? parsed.state : null); }
    catch (error) { localError('storageVersion', error.message); }
  }
  function localCandidate(raw) {
    let saved = safeParse(raw);
    if (!isPlain(saved)) return null;
    checkLocalVersion(saved);
    if (has(saved, 'backupDate') && has(saved, 'state')) {
      if (!validDateKey(saved.backupDate) || !isPlain(saved.state)) return null;
      saved = saved.state;
    }
    if (!RECOGNIZED_KEYS.some(key => has(saved, key))) return null;
    return saved;
  }

  function load(defaults, todayKey, options) {
    if (staleStorage) throw staleError();
    // load() is startup-only in the application; snapshot before migration.
    expectedStorage = readActive();
    const opts = Object.assign({}, options, {strict: false, protectLocal: true});
    let migrated = null, selectedKey = null, foundExisting = false;
    // Check every active usable save before rotating any backups. Never rotate
    // a rejected primary into the backup when recovering from another slot.
    for (const key of [PRIMARY_KEY, BACKUP_KEY, DAILY_BACKUP_KEY, ...LEGACY_KEYS]) {
      if (migrated && LEGACY_KEYS.includes(key)) break;
      const raw = expectedStorage.has(key) ? expectedStorage.get(key) : localStorage.getItem(key);
      if (raw === null) continue;
      foundExisting = true;
      const saved = localCandidate(raw);
      if (!saved) continue;
      if (saved.storageVersion === CURRENT_VERSION && REQUIRED_CURRENT_KEYS.some(k => !has(saved, k))) {
        localError('storageVersion', '現行版本缺少必要欄位');
      }
      const candidate = migrate(saved, defaults, todayKey, opts);
      if (!migrated) { migrated = candidate; selectedKey = key; }
    }
    if (!migrated) {
      if (foundExisting) {
        const error = new Error('現有存檔無法辨識，沒有可安全載入的備份');
        error.code = 'UNRECOGNIZED_LOCAL_SAVE';
        throw error;
      }
      migrated = migrate(null, defaults, todayKey, opts);
    }
    writeBackups(migrated, selectedKey === PRIMARY_KEY);
    return migrated;
  }

  function save(state) {
    const clean = clone(state);
    clean.storageVersion = CURRENT_VERSION;
    clean.updatedAt = Date.now();
    writeBackups(clean);
  }

  function exportToFile(state) {
    const payload = {
      app: '萌寵數學餵養樂園',
      storageVersion: CURRENT_VERSION,
      exportedAt: new Date().toISOString(),
      state: clone(state)
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {type: 'application/json'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `萌寵數學存檔_${stamp}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  // Reads, validates and migrates an import file. It never touches storage or the live state:
  // any failure throws before the caller changes anything.
  async function importFromFile(file, defaults, todayKey, options) {
    if (!file || typeof file.text !== 'function') throw new Error('找不到存檔檔案');
    if (typeof file.size === 'number' && file.size > MAX_IMPORT_BYTES) {
      throw new Error(`檔案過大（上限 ${Math.floor(MAX_IMPORT_BYTES / 1024)} KB）`);
    }
    let text = await file.text();
    if (text.length > MAX_IMPORT_BYTES) throw new Error(`檔案過大（上限 ${Math.floor(MAX_IMPORT_BYTES / 1024)} KB）`);
    text = text.replace(/^\uFEFF/, '');
    if (!text.trim()) throw new Error('檔案是空的');
    if (jsonDepthExceeds(text, MAX_JSON_DEPTH)) throw new Error('JSON 巢狀層數過深，不是有效的存檔');
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new Error('檔案不是有效的 JSON 存檔'); }
    if (!isPlain(parsed)) throw new Error('存檔內容必須是 JSON 物件');
    let rawState = parsed;
    if (has(parsed, 'state')) {
      if (!isPlain(parsed.state)) throw new Error('找不到遊戲資料');
      rawState = parsed.state;
    }
    if (!RECOGNIZED_KEYS.some(key => has(rawState, key))) throw new Error('找不到可辨識的遊戲資料，這不是萌寵數學存檔');
    let version = has(rawState, 'storageVersion') ? rawState.storageVersion : parsed.storageVersion;
    checkVersionDeclarations(parsed, rawState);
    if (version === CURRENT_VERSION) {
      const missing = REQUIRED_CURRENT_KEYS.filter(key => !has(rawState, key));
      if (missing.length) throw new Error(`存檔缺少必要欄位：${missing.join('、')}`);
    }
    const warnings = [];
    const migrated = migrate(rawState, defaults, todayKey, Object.assign({}, options, {strict: true, version, warnings}));
    api.lastImportReport = {warnings};
    return migrated;
  }

  // Raw storage snapshot so a failed import can put back exactly what was there.
  // R7-CL-001 (Grok): return verification status; do not swallow restore failures.
  // After attempting restore, re-read and compare against the snapshot.
  // Browser localStorage provides no atomicity or durability guarantees.
  function snapshotStorage() {
    const snapshot = Array.from(assertFresh());
    // Refuse an import before applying or rolling back if a newer save is already present.
    for (const [, raw] of snapshot) checkLocalVersion(safeParse(raw));
    return snapshot;
  }
  function restoreStorage(snapshot) {
    const errors = [];
    for (const [key, value] of snapshot) {
      try {
        writeOwned(key, value);
      } catch (e) {
        errors.push({ key, error: (e && e.message) || String(e) });
      }
    }
    // Always re-read to verify, even if no exceptions were thrown.
    const verification = snapshot.map(([key, expected]) => {
      let actual;
      try { actual = localStorage.getItem(key); } catch (e) { actual = undefined; }
      return { key, match: actual === expected, expectedNull: expected === null, actualNull: actual === null };
    });
    const fullyVerified = errors.length === 0 && verification.every(v => v.match);
    return { ok: fullyVerified, errors, verification, note: 'localStorage has no transactional or crash-safety guarantees' };
  }

  const api = window.SaveSystem = {
    version: CURRENT_VERSION,
    maxImportBytes: MAX_IMPORT_BYTES,
    lastImportReport: {warnings: []},
    snapshotStorage,
    restoreStorage,
    assertFresh,
    isStale,
    todayKey,
    refreshDaily,
    preserveDailyClaims,
    load,
    save,
    exportToFile,
    importFromFile
  };
})();