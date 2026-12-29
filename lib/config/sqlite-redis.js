import { EventEmitter } from "node:events"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"

const GLOBAL_PUBSUB_BUS = new EventEmitter()
GLOBAL_PUBSUB_BUS.setMaxListeners(0)

function toStr(val) {
  if (val === null || val === undefined) return ""
  if (Buffer.isBuffer(val)) return val.toString("utf8")
  return typeof val === "string" ? val : String(val)
}

function parseStrictInt(raw) {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) throw new Error("ERR value is not an integer or out of range")
    return raw
  }
  const s = String(raw).trim()
  if (!/^[+-]?\d+$/.test(s)) {
    throw new Error("ERR value is not an integer or out of range")
  }
  const n = Number(s)
  if (!Number.isSafeInteger(n)) {
    throw new Error("ERR value is not an integer or out of range")
  }
  return n
}

function parseStrictFloat(raw) {
  if (typeof raw === "number") {
    if (Number.isNaN(raw)) throw new Error("ERR value is not a valid float")
    return raw
  }
  const s = String(raw).trim()
  if (!s) throw new Error("ERR value is not a valid float")
  if (s === "+inf" || s === "inf" || s === "Infinity") return Infinity
  if (s === "-inf" || s === "-Infinity") return -Infinity
  const n = Number(s)
  if (Number.isNaN(n)) throw new Error("ERR value is not a valid float")
  return n
}

function parseScoreBound(bound) {
  if (typeof bound === "number") return { val: bound, exclusive: false }
  const s = String(bound).trim()
  if (s === "-inf") return { val: -Infinity, exclusive: false }
  if (s === "+inf" || s === "inf") return { val: Infinity, exclusive: false }
  if (s.startsWith("(")) {
    return { val: parseStrictFloat(s.slice(1)), exclusive: true }
  }
  return { val: parseStrictFloat(s), exclusive: false }
}

export function globToRegExp(pattern) {
  const pat = toStr(pattern || "*")
  if (pat === "*") return null
  let re = "^"
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]
    if (ch === "\\") {
      if (i + 1 < pat.length) {
        re += pat[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      } else {
        re += "\\\\"
      }
    } else if (ch === "*") {
      re += ".*"
    } else if (ch === "?") {
      re += "."
    } else if (ch === "[") {
      const close = pat.indexOf("]", i + 1)
      if (close !== -1) {
        let inner = pat.slice(i + 1, close)
        if (inner.startsWith("!")) inner = "^" + inner.slice(1)
        re += "[" + inner + "]"
        i = close
      } else {
        re += "\\["
      }
    } else {
      re += ch.replace(/[.+^${}()|\\]/g, "\\$&")
    }
  }
  re += "$"
  return new RegExp(re, "s")
}

function normalizeSliceBounds(len, startRaw, stopRaw) {
  if (len <= 0) return null
  let s = parseStrictInt(startRaw)
  let e = parseStrictInt(stopRaw)
  if (s < 0) s = Math.max(0, len + s)
  if (e < 0) e = len + e
  if (e >= len) e = len - 1
  if (s > e || s >= len || e < 0) return null
  return [s, e]
}

export async function hasNodeSqlite(injectedCtor) {
  if (injectedCtor) return true
  try {
    const mod = await import("node:sqlite")
    return Boolean(mod.Database ?? mod.DatabaseSync)
  } catch {
    return false
  }
}

export async function resolveSqliteConstructor(injectedCtor) {
  if (injectedCtor) return injectedCtor
  let mod
  try {
    mod = await import("node:sqlite")
  } catch (err) {
    throw new Error(
      `无法加载内置模块 node:sqlite（当前 Node ${process.version}，需 Node.js >= 22.5，推荐 >= 24 LTS）: ${err.message}`,
    )
  }
  const Ctor = mod.Database ?? mod.DatabaseSync
  if (!Ctor) {
    throw new Error("node:sqlite 未导出 Database 或 DatabaseSync")
  }
  return Ctor
}

export const SQLITE_REDIS_SCHEMA_SQL = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS rk_meta (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    type TEXT NOT NULL,
    exp INTEGER,
    PRIMARY KEY (db, k)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_rk_meta_exp
    ON rk_meta (exp) WHERE exp IS NOT NULL;

  CREATE TABLE IF NOT EXISTS rk_str (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    v TEXT NOT NULL,
    PRIMARY KEY (db, k),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_hash (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    f TEXT NOT NULL,
    v TEXT NOT NULL,
    PRIMARY KEY (db, k, f),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_list (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    seq INTEGER NOT NULL,
    v TEXT NOT NULL,
    PRIMARY KEY (db, k, seq),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_set (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    m TEXT NOT NULL,
    PRIMARY KEY (db, k, m),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_zset (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    m TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (db, k, m),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_rk_zset_score
    ON rk_zset (db, k, score ASC, m ASC);
`

export class SqliteRedisEngine {
  constructor(SqliteDB, filePath) {
    this.filePath = filePath
    if (filePath !== ":memory:") {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
    }
    try {
      this.db = new SqliteDB(filePath, { timeout: 5000 })
    } catch {
      this.db = new SqliteDB(filePath)
    }

    this.db.exec(SQLITE_REDIS_SCHEMA_SQL)

    this.txDepth = 0
    this.closed = false
    this.stmts = {
      getMeta: this.db.prepare("SELECT type, exp FROM rk_meta WHERE db = ? AND k = ?"),
      upsertMeta: this.db.prepare(
        "INSERT INTO rk_meta (db, k, type, exp) VALUES (?, ?, ?, ?) ON CONFLICT(db, k) DO UPDATE SET type = excluded.type, exp = excluded.exp",
      ),
      setExp: this.db.prepare("UPDATE rk_meta SET exp = ? WHERE db = ? AND k = ?"),
      delKey: this.db.prepare("DELETE FROM rk_meta WHERE db = ? AND k = ?"),
      purgeExpired: this.db.prepare("DELETE FROM rk_meta WHERE exp IS NOT NULL AND exp <= ?"),
      listKeys: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC",
      ),
      countDb: this.db.prepare(
        "SELECT COUNT(*) AS c FROM rk_meta WHERE db = ? AND (exp IS NULL OR exp > ?)",
      ),
      flushDb: this.db.prepare("DELETE FROM rk_meta WHERE db = ?"),
      flushAll: this.db.prepare("DELETE FROM rk_meta"),

      getStr: this.db.prepare("SELECT v FROM rk_str WHERE db = ? AND k = ?"),
      upsertStr: this.db.prepare(
        "INSERT INTO rk_str (db, k, v) VALUES (?, ?, ?) ON CONFLICT(db, k) DO UPDATE SET v = excluded.v",
      ),

      hGet: this.db.prepare("SELECT v FROM rk_hash WHERE db = ? AND k = ? AND f = ?"),
      hUpsert: this.db.prepare(
        "INSERT INTO rk_hash (db, k, f, v) VALUES (?, ?, ?, ?) ON CONFLICT(db, k, f) DO UPDATE SET v = excluded.v",
      ),
      hDel: this.db.prepare("DELETE FROM rk_hash WHERE db = ? AND k = ? AND f = ?"),
      hGetAll: this.db.prepare("SELECT f, v FROM rk_hash WHERE db = ? AND k = ? ORDER BY f ASC"),
      hKeys: this.db.prepare("SELECT f FROM rk_hash WHERE db = ? AND k = ? ORDER BY f ASC"),
      hVals: this.db.prepare("SELECT v FROM rk_hash WHERE db = ? AND k = ? ORDER BY f ASC"),
      hLen: this.db.prepare("SELECT COUNT(*) AS c FROM rk_hash WHERE db = ? AND k = ?"),

      lMinSeq: this.db.prepare("SELECT MIN(seq) AS s FROM rk_list WHERE db = ? AND k = ?"),
      lMaxSeq: this.db.prepare("SELECT MAX(seq) AS s FROM rk_list WHERE db = ? AND k = ?"),
      lInsert: this.db.prepare("INSERT INTO rk_list (db, k, seq, v) VALUES (?, ?, ?, ?)"),
      lAll: this.db.prepare("SELECT seq, v FROM rk_list WHERE db = ? AND k = ? ORDER BY seq ASC"),
      lHeadN: this.db.prepare(
        "SELECT seq, v FROM rk_list WHERE db = ? AND k = ? ORDER BY seq ASC LIMIT ?",
      ),
      lTailN: this.db.prepare(
        "SELECT seq, v FROM rk_list WHERE db = ? AND k = ? ORDER BY seq DESC LIMIT ?",
      ),
      lDelSeq: this.db.prepare("DELETE FROM rk_list WHERE db = ? AND k = ? AND seq = ?"),
      lUpdSeq: this.db.prepare("UPDATE rk_list SET v = ? WHERE db = ? AND k = ? AND seq = ?"),
      lLen: this.db.prepare("SELECT COUNT(*) AS c FROM rk_list WHERE db = ? AND k = ?"),

      sInsert: this.db.prepare("INSERT OR IGNORE INTO rk_set (db, k, m) VALUES (?, ?, ?)"),
      sDel: this.db.prepare("DELETE FROM rk_set WHERE db = ? AND k = ? AND m = ?"),
      sHas: this.db.prepare("SELECT 1 AS ok FROM rk_set WHERE db = ? AND k = ? AND m = ?"),
      sMembers: this.db.prepare("SELECT m FROM rk_set WHERE db = ? AND k = ? ORDER BY m ASC"),
      sCard: this.db.prepare("SELECT COUNT(*) AS c FROM rk_set WHERE db = ? AND k = ?"),

      zGetScore: this.db.prepare("SELECT score FROM rk_zset WHERE db = ? AND k = ? AND m = ?"),
      zUpsert: this.db.prepare(
        "INSERT INTO rk_zset (db, k, m, score) VALUES (?, ?, ?, ?) ON CONFLICT(db, k, m) DO UPDATE SET score = excluded.score",
      ),
      zDel: this.db.prepare("DELETE FROM rk_zset WHERE db = ? AND k = ? AND m = ?"),
      zCard: this.db.prepare("SELECT COUNT(*) AS c FROM rk_zset WHERE db = ? AND k = ?"),
      zAllAsc: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score ASC, m ASC",
      ),
      zAllDesc: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score DESC, m DESC",
      ),
    }

    this.gcTimer = setInterval(() => {
      if (!this.closed) {
        try {
          this.purgeExpired()
        } catch {}
      }
    }, 60_000)
    this.gcTimer.unref?.()
  }

  runInTx(fn) {
    const depth = this.txDepth
    const sp = `rk_sp_${depth}`
    this.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`)
    this.txDepth++
    try {
      const result = fn()
      this.txDepth--
      this.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${sp}`)
      return result
    } catch (err) {
      this.txDepth--
      try {
        this.db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`)
      } catch {}
      throw err
    }
  }

  purgeExpired(now = Date.now()) {
    return Number(this.stmts.purgeExpired.run(now).changes)
  }

  liveMeta(dbIdx, key, now = Date.now()) {
    const row = this.stmts.getMeta.get(dbIdx, key)
    if (!row) return null
    if (row.exp !== null && row.exp <= now) {
      this.stmts.delKey.run(dbIdx, key)
      return null
    }
    return row
  }

  ensureType(dbIdx, key, expectedType, createIfMissing = false, now = Date.now()) {
    const meta = this.liveMeta(dbIdx, key, now)
    if (meta && meta.type !== expectedType) {
      throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value")
    }
    if (!meta && createIfMissing) {
      this.stmts.upsertMeta.run(dbIdx, key, expectedType, null)
    }
    return meta
  }

  checkpoint(mode = "PASSIVE") {
    if (this.closed || this.filePath === ":memory:") return
    this.db.exec(`PRAGMA wal_checkpoint(${mode})`)
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.gcTimer)
    try {
      this.purgeExpired()
      this.checkpoint("TRUNCATE")
    } catch {}
    try {
      this.db.close()
    } catch {}
  }
}

export class SqliteRedisClient extends EventEmitter {
  constructor(engine, options = {}) {
    super()
    this.setMaxListeners(0)
    this._engine = engine
    this.options = options
    this._db = Number(options.database ?? options.db ?? 0) || 0
    this._ownsEngine = options.ownsEngine !== false
    this._subs = new Map()
    this._psubs = new Map()
    this._clientName = null
    this.isSqlite = true
    this.isOpen = true
    this.isReady = true
    this.tcpServer = null
  }

  get stmts() {
    return this._engine.stmts
  }

  _tx(fn) {
    return this._engine.runInTx(fn)
  }

  async connect() {
    this.isOpen = true
    this.isReady = true
    queueMicrotask(() => {
      this.emit("connect")
      this.emit("ready")
    })
    return this._proxy ?? this
  }

  async ping(message) {
    return message !== undefined ? toStr(message) : "PONG"
  }

  async echo(message) {
    return toStr(message)
  }

  async select(dbIndex) {
    const idx = parseStrictInt(dbIndex)
    if (idx < 0) throw new Error("ERR DB index is out of range")
    this._db = idx
    return "OK"
  }

  async save() {
    this._engine.purgeExpired()
    this._engine.checkpoint("PASSIVE")
    return "OK"
  }

  async bgSave() {
    return this.save()
  }

  async flushDb() {
    this.stmts.flushDb.run(this._db)
    return "OK"
  }

  async flushAll() {
    this.stmts.flushAll.run()
    return "OK"
  }

  async dbSize() {
    const row = this.stmts.countDb.get(this._db, Date.now())
    return Number(row?.c ?? 0)
  }

  async time() {
    const now = Date.now()
    return [String(Math.floor(now / 1000)), String((now % 1000) * 1000)]
  }

  async info() {
    const count = await this.dbSize()
    return [
      "# Server",
      "redis_version:7.2.0-node-sqlite",
      `process_id:${process.pid}`,
      "# Keyspace",
      count > 0 ? `db${this._db}:keys=${count},expires=0,avg_ttl=0` : "",
    ]
      .filter(Boolean)
      .join("\r\n")
  }

  async clientSetName(name) {
    this._clientName = toStr(name)
    return "OK"
  }

  async clientGetName() {
    return this._clientName
  }

  async configGet() {
    return {}
  }

  async configSet() {
    return "OK"
  }

  duplicate(overrides = {}) {
    return wrapClientProxy(
      new SqliteRedisClient(this._engine, {
        ...this.options,
        database: overrides.database ?? this._db,
        ownsEngine: false,
      }),
    )
  }

  async quit() {
    await this._unsubscribeAll()
    if (this.tcpServer) {
      const srv = this.tcpServer
      this.tcpServer = null
      await new Promise(resolve => srv.close(() => resolve()))
    }
    this.isOpen = false
    this.isReady = false
    if (this._ownsEngine) {
      this._engine.close()
    }
    this.emit("end")
    return "OK"
  }

  async disconnect() {
    return this.quit()
  }

  async type(key) {
    const meta = this._engine.liveMeta(this._db, toStr(key))
    return meta ? meta.type : "none"
  }

  async del(...rawArgs) {
    const keys = rawArgs.flat().map(toStr)
    if (!keys.length) return 0
    const now = Date.now()
    return this._tx(() => {
      let removed = 0
      for (const k of keys) {
        const meta = this._engine.liveMeta(this._db, k, now)
        if (meta) {
          removed += Number(this.stmts.delKey.run(this._db, k).changes)
        }
      }
      return removed
    })
  }

  async unlink(...rawArgs) {
    return this.del(...rawArgs)
  }

  async exists(...rawArgs) {
    const keys = rawArgs.flat().map(toStr)
    const now = Date.now()
    let count = 0
    for (const k of keys) {
      if (this._engine.liveMeta(this._db, k, now)) count++
    }
    return count
  }

  _applyExpireMs(key, targetExpMs, mode) {
    const k = toStr(key)
    const now = Date.now()
    return this._tx(() => {
      const meta = this._engine.liveMeta(this._db, k, now)
      if (!meta) return false
      const m = mode ? String(mode).toUpperCase() : null
      const cur = meta.exp
      if (m === "NX" && cur !== null) return false
      if (m === "XX" && cur === null) return false
      if (m === "GT" && (cur === null || targetExpMs <= cur)) return false
      if (m === "LT" && cur !== null && targetExpMs >= cur) return false

      if (targetExpMs <= now) {
        this.stmts.delKey.run(this._db, k)
        return true
      }
      this.stmts.setExp.run(Math.trunc(targetExpMs), this._db, k)
      return true
    })
  }

  async expire(key, seconds, mode) {
    const sec = parseStrictInt(seconds)
    return this._applyExpireMs(key, Date.now() + sec * 1000, mode)
  }

  async pExpire(key, milliseconds, mode) {
    const ms = parseStrictInt(milliseconds)
    return this._applyExpireMs(key, Date.now() + ms, mode)
  }

  async expireAt(key, timestampSec, mode) {
    const ts =
      timestampSec instanceof Date
        ? Math.floor(timestampSec.getTime() / 1000)
        : parseStrictInt(timestampSec)
    return this._applyExpireMs(key, ts * 1000, mode)
  }

  async pExpireAt(key, timestampMs, mode) {
    const ts = timestampMs instanceof Date ? timestampMs.getTime() : parseStrictInt(timestampMs)
    return this._applyExpireMs(key, ts, mode)
  }

  async persist(key) {
    const k = toStr(key)
    return this._tx(() => {
      const meta = this._engine.liveMeta(this._db, k)
      if (!meta || meta.exp === null) return false
      this.stmts.setExp.run(null, this._db, k)
      return true
    })
  }

  async pTTL(key) {
    const meta = this._engine.liveMeta(this._db, toStr(key))
    if (!meta) return -2
    if (meta.exp === null) return -1
    return Math.max(0, meta.exp - Date.now())
  }

  async ttl(key) {
    const pttl = await this.pTTL(key)
    if (pttl < 0) return pttl
    return Math.max(0, Math.ceil(pttl / 1000))
  }

  _matchingLiveKeys(pattern = "*", expectedType = null) {
    const now = Date.now()
    const re = globToRegExp(pattern)
    const typeFilter = expectedType ? String(expectedType).toLowerCase() : null
    const rows = this.stmts.listKeys.all(this._db, now)
    const out = []
    for (const r of rows) {
      if (typeFilter && r.type !== typeFilter) continue
      if (!re || re.test(r.k)) out.push(r.k)
    }
    return out
  }

  async keys(pattern = "*") {
    return this._matchingLiveKeys(pattern)
  }

  async scan(cursor = 0, options = {}) {
    const offset = Math.max(0, parseStrictInt(cursor || 0))
    const match = options?.MATCH ?? options?.match ?? "*"
    const count = Math.max(1, parseStrictInt(options?.COUNT ?? options?.count ?? 10))
    const typeFilter = options?.TYPE ?? options?.type ?? null
    const all = this._matchingLiveKeys(match, typeFilter)
    const slice = all.slice(offset, offset + count)
    const nextCursor = offset + count < all.length ? offset + count : 0
    return { cursor: nextCursor, keys: slice }
  }

  async *scanIterator(options = {}) {
    let cursor = 0
    do {
      const reply = await this.scan(cursor, options)
      cursor = reply.cursor
      for (const k of reply.keys) yield k
    } while (cursor !== 0)
  }

  async randomKey() {
    const all = this._matchingLiveKeys("*")
    if (!all.length) return null
    return all[Math.floor(Math.random() * all.length)]
  }

  _copySync(srcDb, src, dstDb, dst, replace = false) {
    const meta = this._engine.liveMeta(srcDb, src)
    if (!meta) return false
    if (srcDb === dstDb && src === dst) return true
    if (this._engine.liveMeta(dstDb, dst)) {
      if (!replace) return false
      this.stmts.delKey.run(dstDb, dst)
    }
    this.stmts.upsertMeta.run(dstDb, dst, meta.type, meta.exp)
    if (meta.type === "string") {
      const row = this.stmts.getStr.get(srcDb, src)
      this.stmts.upsertStr.run(dstDb, dst, row.v)
    } else if (meta.type === "hash") {
      for (const r of this.stmts.hGetAll.all(srcDb, src)) {
        this.stmts.hUpsert.run(dstDb, dst, r.f, r.v)
      }
    } else if (meta.type === "list") {
      for (const r of this.stmts.lAll.all(srcDb, src)) {
        this.stmts.lInsert.run(dstDb, dst, r.seq, r.v)
      }
    } else if (meta.type === "set") {
      for (const r of this.stmts.sMembers.all(srcDb, src)) {
        this.stmts.sInsert.run(dstDb, dst, r.m)
      }
    } else if (meta.type === "zset") {
      for (const r of this.stmts.zAllAsc.all(srcDb, src)) {
        this.stmts.zUpsert.run(dstDb, dst, r.m, r.score)
      }
    }
    return true
  }

  async copy(srcKey, dstKey, options = {}) {
    const src = toStr(srcKey)
    const dst = toStr(dstKey)
    const dstDb = options?.DB !== undefined ? parseStrictInt(options.DB) : this._db
    return this._tx(() => this._copySync(this._db, src, dstDb, dst, Boolean(options?.REPLACE)))
  }

  _renameSync(src, dst) {
    if (!this._engine.liveMeta(this._db, src)) throw new Error("ERR no such key")
    if (src === dst) return "OK"
    this._copySync(this._db, src, this._db, dst, true)
    this.stmts.delKey.run(this._db, src)
    return "OK"
  }

  async rename(srcKey, dstKey) {
    return this._tx(() => this._renameSync(toStr(srcKey), toStr(dstKey)))
  }

  async renameNX(srcKey, dstKey) {
    const src = toStr(srcKey)
    const dst = toStr(dstKey)
    return this._tx(() => {
      if (!this._engine.liveMeta(this._db, src)) throw new Error("ERR no such key")
      if (src === dst || this._engine.liveMeta(this._db, dst)) return false
      this._renameSync(src, dst)
      return true
    })
  }

  _getStrSync(key, now = Date.now()) {
    const meta = this._engine.ensureType(this._db, key, "string", false, now)
    if (!meta) return null
    const row = this.stmts.getStr.get(this._db, key)
    return row ? row.v : null
  }

  async get(key) {
    return this._getStrSync(toStr(key))
  }

  _parseSetOptions(extraArgs) {
    if (!extraArgs.length) return {}
    if (
      extraArgs.length === 1 &&
      extraArgs[0] &&
      typeof extraArgs[0] === "object" &&
      !Array.isArray(extraArgs[0])
    ) {
      return extraArgs[0]
    }
    const opts = {}
    for (let i = 0; i < extraArgs.length; i++) {
      const token = String(extraArgs[i]).toUpperCase()
      if (token === "EX") opts.EX = parseStrictInt(extraArgs[++i])
      else if (token === "PX") opts.PX = parseStrictInt(extraArgs[++i])
      else if (token === "EXAT") opts.EXAT = parseStrictInt(extraArgs[++i])
      else if (token === "PXAT") opts.PXAT = parseStrictInt(extraArgs[++i])
      else if (token === "KEEPTTL") opts.KEEPTTL = true
      else if (token === "NX") opts.NX = true
      else if (token === "XX") opts.XX = true
      else if (token === "GET") opts.GET = true
    }
    return opts
  }

  async set(key, value, ...extraArgs) {
    const k = toStr(key)
    const v = toStr(value)
    const opts = this._parseSetOptions(extraArgs)
    const now = Date.now()

    return this._tx(() => {
      const meta = this._engine.liveMeta(this._db, k, now)
      let prevVal = null
      if (opts.GET) {
        if (meta && meta.type !== "string") {
          throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value")
        }
        if (meta) prevVal = this.stmts.getStr.get(this._db, k)?.v ?? null
      }

      if (opts.NX && meta) return opts.GET ? prevVal : null
      if (opts.XX && !meta) return opts.GET ? prevVal : null

      let exp = null
      if (opts.EX !== undefined) exp = now + parseStrictInt(opts.EX) * 1000
      else if (opts.PX !== undefined) exp = now + parseStrictInt(opts.PX)
      else if (opts.EXAT !== undefined) {
        const ts =
          opts.EXAT instanceof Date
            ? Math.floor(opts.EXAT.getTime() / 1000)
            : parseStrictInt(opts.EXAT)
        exp = ts * 1000
      } else if (opts.PXAT !== undefined) {
        exp = opts.PXAT instanceof Date ? opts.PXAT.getTime() : parseStrictInt(opts.PXAT)
      } else if (opts.KEEPTTL && meta) {
        exp = meta.exp
      }

      if (meta && meta.type !== "string") {
        this.stmts.delKey.run(this._db, k)
      }

      if (exp !== null && exp <= now) {
        this.stmts.delKey.run(this._db, k)
        return opts.GET ? prevVal : "OK"
      }

      this.stmts.upsertMeta.run(this._db, k, "string", exp === null ? null : Math.trunc(exp))
      this.stmts.upsertStr.run(this._db, k, v)
      return opts.GET ? prevVal : "OK"
    })
  }

  async setEx(key, seconds, value) {
    return this.set(key, value, { EX: parseStrictInt(seconds) })
  }

  async pSetEx(key, milliseconds, value) {
    return this.set(key, value, { PX: parseStrictInt(milliseconds) })
  }

  async setNX(key, value) {
    const res = await this.set(key, value, { NX: true })
    return res === "OK"
  }

  async getDel(key) {
    const k = toStr(key)
    return this._tx(() => {
      const val = this._getStrSync(k)
      if (val !== null) this.stmts.delKey.run(this._db, k)
      return val
    })
  }

  async getSet(key, value) {
    return this.set(key, value, { GET: true })
  }

  async getEx(key, opts = {}) {
    const k = toStr(key)
    const now = Date.now()
    return this._tx(() => {
      const val = this._getStrSync(k, now)
      if (val === null) return null
      if (opts.PERSIST) {
        this.stmts.setExp.run(null, this._db, k)
      } else if (opts.EX !== undefined) {
        this._applyExpireMs(k, now + parseStrictInt(opts.EX) * 1000)
      } else if (opts.PX !== undefined) {
        this._applyExpireMs(k, now + parseStrictInt(opts.PX))
      } else if (opts.EXAT !== undefined) {
        this._applyExpireMs(k, parseStrictInt(opts.EXAT) * 1000)
      } else if (opts.PXAT !== undefined) {
        this._applyExpireMs(k, parseStrictInt(opts.PXAT))
      }
      return val
    })
  }

  async mGet(...rawArgs) {
    const keys = rawArgs.flat().map(toStr)
    const now = Date.now()
    return keys.map(k => this._getStrSync(k, now))
  }

  _normalizeMSetPairs(args) {
    const pairs = []
    if (args.length === 1) {
      const arg = args[0]
      if (Array.isArray(arg)) {
        if (Array.isArray(arg[0])) {
          for (const [k, v] of arg) pairs.push([toStr(k), toStr(v)])
        } else {
          for (let i = 0; i < arg.length; i += 2) pairs.push([toStr(arg[i]), toStr(arg[i + 1])])
        }
      } else if (arg instanceof Map) {
        for (const [k, v] of arg.entries()) pairs.push([toStr(k), toStr(v)])
      } else if (arg && typeof arg === "object") {
        for (const [k, v] of Object.entries(arg)) pairs.push([toStr(k), toStr(v)])
      }
    } else {
      for (let i = 0; i < args.length; i += 2) pairs.push([toStr(args[i]), toStr(args[i + 1])])
    }
    return pairs
  }

  async mSet(...args) {
    const pairs = this._normalizeMSetPairs(args)
    this._tx(() => {
      for (const [k, v] of pairs) {
        const meta = this._engine.liveMeta(this._db, k)
        if (meta && meta.type !== "string") this.stmts.delKey.run(this._db, k)
        this.stmts.upsertMeta.run(this._db, k, "string", null)
        this.stmts.upsertStr.run(this._db, k, v)
      }
    })
    return "OK"
  }

  async mSetNX(...args) {
    const pairs = this._normalizeMSetPairs(args)
    return this._tx(() => {
      const now = Date.now()
      for (const [k] of pairs) {
        if (this._engine.liveMeta(this._db, k, now)) return false
      }
      for (const [k, v] of pairs) {
        this.stmts.upsertMeta.run(this._db, k, "string", null)
        this.stmts.upsertStr.run(this._db, k, v)
      }
      return true
    })
  }

  async incrBy(key, increment) {
    const k = toStr(key)
    const delta = parseStrictInt(increment)
    const now = Date.now()
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false, now)
      let current = 0
      let exp = null
      if (meta) {
        exp = meta.exp
        const row = this.stmts.getStr.get(this._db, k)
        current = row ? parseStrictInt(row.v) : 0
      }
      const next = current + delta
      if (!Number.isSafeInteger(next)) {
        throw new Error("ERR increment or decrement would overflow")
      }
      this.stmts.upsertMeta.run(this._db, k, "string", exp)
      this.stmts.upsertStr.run(this._db, k, String(next))
      return next
    })
  }

  async incr(key) {
    return this.incrBy(key, 1)
  }

  async decr(key) {
    return this.incrBy(key, -1)
  }

  async decrBy(key, decrement) {
    return this.incrBy(key, -parseStrictInt(decrement))
  }

  async incrByFloat(key, increment) {
    const k = toStr(key)
    const delta = parseStrictFloat(increment)
    if (!Number.isFinite(delta)) throw new Error("ERR increment would produce NaN or Infinity")
    const now = Date.now()
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false, now)
      let current = 0
      let exp = null
      if (meta) {
        exp = meta.exp
        const row = this.stmts.getStr.get(this._db, k)
        current = row ? parseStrictFloat(row.v) : 0
      }
      const next = current + delta
      if (!Number.isFinite(next)) throw new Error("ERR increment would produce NaN or Infinity")
      const formatted = String(Number(next.toPrecision(17)))
      this.stmts.upsertMeta.run(this._db, k, "string", exp)
      this.stmts.upsertStr.run(this._db, k, formatted)
      return formatted
    })
  }

  async append(key, value) {
    const k = toStr(key)
    const suffix = toStr(value)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false)
      const prev = meta ? (this.stmts.getStr.get(this._db, k)?.v ?? "") : ""
      const next = prev + suffix
      this.stmts.upsertMeta.run(this._db, k, "string", meta ? meta.exp : null)
      this.stmts.upsertStr.run(this._db, k, next)
      return Buffer.byteLength(next, "utf8")
    })
  }

  async strLen(key) {
    const val = await this.get(key)
    return val === null ? 0 : Buffer.byteLength(val, "utf8")
  }

  async getRange(key, start, end) {
    const val = await this.get(key)
    if (val === null) return ""
    const buf = Buffer.from(val, "utf8")
    const bounds = normalizeSliceBounds(buf.length, start, end)
    if (!bounds) return ""
    return buf.subarray(bounds[0], bounds[1] + 1).toString("utf8")
  }

  async setRange(key, offsetRaw, value) {
    const k = toStr(key)
    const off = parseStrictInt(offsetRaw)
    if (off < 0) throw new Error("ERR offset is out of range")
    const patch = Buffer.from(toStr(value), "utf8")
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false)
      const prev = Buffer.from(meta ? (this.stmts.getStr.get(this._db, k)?.v ?? "") : "", "utf8")
      if (!patch.length && !meta) return 0
      const outLen = Math.max(prev.length, off + patch.length)
      const out = Buffer.alloc(outLen, 0)
      prev.copy(out, 0)
      patch.copy(out, off)
      const str = out.toString("utf8")
      this.stmts.upsertMeta.run(this._db, k, "string", meta ? meta.exp : null)
      this.stmts.upsertStr.run(this._db, k, str)
      return out.length
    })
  }

  _normalizeHashEntries(rest) {
    const entries = []
    if (rest.length === 1) {
      const src = rest[0]
      if (src instanceof Map) {
        for (const [f, v] of src.entries()) entries.push([toStr(f), toStr(v)])
      } else if (Array.isArray(src)) {
        if (Array.isArray(src[0])) {
          for (const [f, v] of src) entries.push([toStr(f), toStr(v)])
        } else {
          for (let i = 0; i < src.length; i += 2) entries.push([toStr(src[i]), toStr(src[i + 1])])
        }
      } else if (src && typeof src === "object") {
        for (const [f, v] of Object.entries(src)) entries.push([toStr(f), toStr(v)])
      }
    } else {
      for (let i = 0; i < rest.length; i += 2) {
        entries.push([toStr(rest[i]), toStr(rest[i + 1])])
      }
    }
    return entries
  }

  async hSet(key, ...rest) {
    const k = toStr(key)
    const entries = this._normalizeHashEntries(rest)
    if (!entries.length) return 0
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "hash", true)
      let added = 0
      for (const [f, v] of entries) {
        const existed = this.stmts.hGet.get(this._db, k, f) !== undefined
        this.stmts.hUpsert.run(this._db, k, f, v)
        if (!existed) added++
      }
      return added
    })
  }

  async hmSet(key, ...rest) {
    await this.hSet(key, ...rest)
    return "OK"
  }

  async hSetNX(key, field, value) {
    const k = toStr(key)
    const f = toStr(field)
    const v = toStr(value)
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "hash", true)
      if (this.stmts.hGet.get(this._db, k, f) !== undefined) return false
      this.stmts.hUpsert.run(this._db, k, f, v)
      return true
    })
  }

  async hGet(key, field) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return null
    const row = this.stmts.hGet.get(this._db, k, toStr(field))
    return row ? row.v : null
  }

  async hStrLen(key, field) {
    const val = await this.hGet(key, field)
    return val === null ? 0 : Buffer.byteLength(val, "utf8")
  }

  async hmGet(key, ...fields) {
    const k = toStr(key)
    const list = fields.flat().map(toStr)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return list.map(() => null)
    return list.map(f => this.stmts.hGet.get(this._db, k, f)?.v ?? null)
  }

  async hGetAll(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    const out = {}
    if (!meta) return out
    for (const r of this.stmts.hGetAll.all(this._db, k)) {
      Object.defineProperty(out, r.f, {
        value: r.v,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
    return out
  }

  async hDel(key, ...fields) {
    const k = toStr(key)
    const list = fields.flat().map(toStr)
    if (!list.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "hash", false)
      if (!meta) return 0
      let removed = 0
      for (const f of list) {
        removed += Number(this.stmts.hDel.run(this._db, k, f).changes)
      }
      if (removed > 0 && Number(this.stmts.hLen.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  async hExists(key, field) {
    const val = await this.hGet(key, field)
    return val !== null
  }

  async hKeys(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return []
    return this.stmts.hKeys.all(this._db, k).map(r => r.f)
  }

  async hVals(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return []
    return this.stmts.hVals.all(this._db, k).map(r => r.v)
  }

  async hLen(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return 0
    return Number(this.stmts.hLen.get(this._db, k).c)
  }

  async hIncrBy(key, field, increment) {
    const k = toStr(key)
    const f = toStr(field)
    const delta = parseStrictInt(increment)
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "hash", true)
      const row = this.stmts.hGet.get(this._db, k, f)
      const cur = row ? parseStrictInt(row.v) : 0
      const next = cur + delta
      this.stmts.hUpsert.run(this._db, k, f, String(next))
      return next
    })
  }

  async hIncrByFloat(key, field, increment) {
    const k = toStr(key)
    const f = toStr(field)
    const delta = parseStrictFloat(increment)
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "hash", true)
      const row = this.stmts.hGet.get(this._db, k, f)
      const cur = row ? parseStrictFloat(row.v) : 0
      const next = cur + delta
      const formatted = String(Number(next.toPrecision(17)))
      this.stmts.hUpsert.run(this._db, k, f, formatted)
      return formatted
    })
  }

  async hScan(key, cursor = 0, options = {}) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return { cursor: 0, tuples: [] }
    const offset = Math.max(0, parseStrictInt(cursor || 0))
    const re = globToRegExp(options?.MATCH ?? options?.match ?? "*")
    const count = Math.max(1, parseStrictInt(options?.COUNT ?? options?.count ?? 10))
    const all = this.stmts.hGetAll
      .all(this._db, k)
      .filter(r => !re || re.test(r.f))
      .map(r => ({ field: r.f, value: r.v }))
    const tuples = all.slice(offset, offset + count)
    return { cursor: offset + count < all.length ? offset + count : 0, tuples }
  }

  _listPush(key, values, isLeft, onlyExisting = false) {
    const k = toStr(key)
    const items = values.flat().map(toStr)
    if (!items.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", !onlyExisting)
      if (onlyExisting && !meta) return 0
      if (isLeft) {
        const minSeq = this.stmts.lMinSeq.get(this._db, k)?.s
        let cur = minSeq === null || minSeq === undefined ? 1 : Number(minSeq)
        for (const v of items) {
          cur -= 1
          this.stmts.lInsert.run(this._db, k, cur, v)
        }
      } else {
        const maxSeq = this.stmts.lMaxSeq.get(this._db, k)?.s
        let cur = maxSeq === null || maxSeq === undefined ? 0 : Number(maxSeq)
        for (const v of items) {
          cur += 1
          this.stmts.lInsert.run(this._db, k, cur, v)
        }
      }
      return Number(this.stmts.lLen.get(this._db, k).c)
    })
  }

  async lPush(key, ...values) {
    return this._listPush(key, values, true, false)
  }

  async rPush(key, ...values) {
    return this._listPush(key, values, false, false)
  }

  async lPushX(key, ...values) {
    return this._listPush(key, values, true, true)
  }

  async rPushX(key, ...values) {
    return this._listPush(key, values, false, true)
  }

  _listPop(key, isLeft, count) {
    const k = toStr(key)
    const hasCount = count !== undefined
    const n = hasCount ? Math.max(0, parseStrictInt(count)) : 1
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) return null
      if (n === 0) return []
      const rows = (isLeft ? this.stmts.lHeadN : this.stmts.lTailN).all(this._db, k, n)
      if (!rows.length) return null
      for (const r of rows) {
        this.stmts.lDelSeq.run(this._db, k, r.seq)
      }
      if (Number(this.stmts.lLen.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      const vals = rows.map(r => r.v)
      return hasCount ? vals : vals[0]
    })
  }

  async lPop(key, count) {
    return this._listPop(key, true, count)
  }

  async rPop(key, count) {
    return this._listPop(key, false, count)
  }

  async lLen(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "list", false)
    if (!meta) return 0
    return Number(this.stmts.lLen.get(this._db, k).c)
  }

  async lRange(key, start, stop) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "list", false)
    if (!meta) return []
    const rows = this.stmts.lAll.all(this._db, k)
    const bounds = normalizeSliceBounds(rows.length, start, stop)
    if (!bounds) return []
    return rows.slice(bounds[0], bounds[1] + 1).map(r => r.v)
  }

  async lIndex(key, index) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "list", false)
    if (!meta) return null
    const rows = this.stmts.lAll.all(this._db, k)
    let idx = parseStrictInt(index)
    if (idx < 0) idx = rows.length + idx
    return idx >= 0 && idx < rows.length ? rows[idx].v : null
  }

  async lSet(key, index, element) {
    const k = toStr(key)
    const v = toStr(element)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) throw new Error("ERR no such key")
      const rows = this.stmts.lAll.all(this._db, k)
      let idx = parseStrictInt(index)
      if (idx < 0) idx = rows.length + idx
      if (idx < 0 || idx >= rows.length) throw new Error("ERR index out of range")
      this.stmts.lUpdSeq.run(v, this._db, k, rows[idx].seq)
      return "OK"
    })
  }

  async lTrim(key, start, stop) {
    const k = toStr(key)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) return "OK"
      const rows = this.stmts.lAll.all(this._db, k)
      const bounds = normalizeSliceBounds(rows.length, start, stop)
      if (!bounds) {
        this.stmts.delKey.run(this._db, k)
        return "OK"
      }
      const [s, e] = bounds
      for (let i = 0; i < rows.length; i++) {
        if (i < s || i > e) this.stmts.lDelSeq.run(this._db, k, rows[i].seq)
      }
      return "OK"
    })
  }

  async lRem(key, count, element) {
    const k = toStr(key)
    const cnt = parseStrictInt(count)
    const target = toStr(element)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) return 0
      const rows = this.stmts.lAll.all(this._db, k)
      if (cnt < 0) rows.reverse()
      const limit = cnt === 0 ? Infinity : Math.abs(cnt)
      let removed = 0
      for (const r of rows) {
        if (r.v === target) {
          this.stmts.lDelSeq.run(this._db, k, r.seq)
          removed++
          if (removed >= limit) break
        }
      }
      if (removed > 0 && Number(this.stmts.lLen.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  async sAdd(key, ...members) {
    const k = toStr(key)
    const list = members.flat().map(toStr)
    if (!list.length) return 0
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "set", true)
      let added = 0
      for (const m of list) {
        added += Number(this.stmts.sInsert.run(this._db, k, m).changes)
      }
      return added
    })
  }

  async sRem(key, ...members) {
    const k = toStr(key)
    const list = members.flat().map(toStr)
    if (!list.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "set", false)
      if (!meta) return 0
      let removed = 0
      for (const m of list) {
        removed += Number(this.stmts.sDel.run(this._db, k, m).changes)
      }
      if (removed > 0 && Number(this.stmts.sCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  async sMembers(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return []
    return this.stmts.sMembers.all(this._db, k).map(r => r.m)
  }

  async sIsMember(key, member) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return false
    return this.stmts.sHas.get(this._db, k, toStr(member)) !== undefined
  }

  async smIsMember(key, members) {
    const k = toStr(key)
    const list = [members].flat().map(toStr)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return list.map(() => false)
    return list.map(m => this.stmts.sHas.get(this._db, k, m) !== undefined)
  }

  async sCard(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return 0
    return Number(this.stmts.sCard.get(this._db, k).c)
  }

  async sPop(key, count) {
    const k = toStr(key)
    const hasCount = count !== undefined
    const n = hasCount ? Math.max(0, parseStrictInt(count)) : 1
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "set", false)
      if (!meta) return hasCount ? [] : null
      const members = this.stmts.sMembers.all(this._db, k).map(r => r.m)
      if (!members.length) return hasCount ? [] : null
      for (let i = members.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[members[i], members[j]] = [members[j], members[i]]
      }
      const picked = members.slice(0, n)
      for (const m of picked) this.stmts.sDel.run(this._db, k, m)
      if (Number(this.stmts.sCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return hasCount ? picked : (picked[0] ?? null)
    })
  }

  async sRandMember(key, count) {
    const members = await this.sMembers(key)
    if (count === undefined) {
      return members.length ? members[Math.floor(Math.random() * members.length)] : null
    }
    const n = parseStrictInt(count)
    if (n === 0 || !members.length) return []
    if (n > 0) {
      const copy = [...members]
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[copy[i], copy[j]] = [copy[j], copy[i]]
      }
      return copy.slice(0, n)
    }
    const out = []
    for (let i = 0; i < Math.abs(n); i++) {
      out.push(members[Math.floor(Math.random() * members.length)])
    }
    return out
  }

  async sMove(srcKey, dstKey, member) {
    const src = toStr(srcKey)
    const dst = toStr(dstKey)
    const m = toStr(member)
    return this._tx(() => {
      const srcMeta = this._engine.ensureType(this._db, src, "set", false)
      this._engine.ensureType(this._db, dst, "set", false)
      if (!srcMeta || this.stmts.sHas.get(this._db, src, m) === undefined) return false
      this.stmts.sDel.run(this._db, src, m)
      if (Number(this.stmts.sCard.get(this._db, src).c) === 0) {
        this.stmts.delKey.run(this._db, src)
      }
      this._engine.ensureType(this._db, dst, "set", true)
      this.stmts.sInsert.run(this._db, dst, m)
      return true
    })
  }

  async sInter(...rawKeys) {
    const keys = rawKeys.flat().map(toStr)
    if (!keys.length) return []
    const sets = []
    for (const k of keys) sets.push(new Set(await this.sMembers(k)))
    return [...sets[0]].filter(m => sets.every(s => s.has(m)))
  }

  async sUnion(...rawKeys) {
    const keys = rawKeys.flat().map(toStr)
    const out = new Set()
    for (const k of keys) {
      for (const m of await this.sMembers(k)) out.add(m)
    }
    return [...out]
  }

  async sDiff(...rawKeys) {
    const keys = rawKeys.flat().map(toStr)
    if (!keys.length) return []
    const base = new Set(await this.sMembers(keys[0]))
    for (let i = 1; i < keys.length; i++) {
      for (const m of await this.sMembers(keys[i])) base.delete(m)
    }
    return [...base]
  }

  async sScan(key, cursor = 0, options = {}) {
    const members = await this.sMembers(key)
    const offset = Math.max(0, parseStrictInt(cursor || 0))
    const re = globToRegExp(options?.MATCH ?? options?.match ?? "*")
    const count = Math.max(1, parseStrictInt(options?.COUNT ?? options?.count ?? 10))
    const filtered = members.filter(m => !re || re.test(m))
    return {
      cursor: offset + count < filtered.length ? offset + count : 0,
      members: filtered.slice(offset, offset + count),
    }
  }

  _normalizeZMembers(membersArg) {
    const list = Array.isArray(membersArg) ? membersArg : [membersArg]
    return list.map(item => ({
      score: parseStrictFloat(item.score),
      value: toStr(item.value),
    }))
  }

  async zAdd(key, membersArg, options = {}) {
    const k = toStr(key)
    const items = this._normalizeZMembers(membersArg)
    if (!items.length) return 0
    if (options?.INCR) {
      if (items.length !== 1) {
        throw new Error("ERR INCR option supports a single increment-element pair")
      }
      return this.zIncrBy(k, items[0].score, items[0].value)
    }

    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "zset", !options?.XX)
      if (options?.XX && !meta) return 0
      let added = 0
      let changed = 0
      for (const { score, value } of items) {
        const existing = this.stmts.zGetScore.get(this._db, k, value)
        if (existing === undefined) {
          if (options?.XX) continue
          this.stmts.zUpsert.run(this._db, k, value, score)
          added++
          changed++
        } else {
          if (options?.NX) continue
          const prev = Number(existing.score)
          if (options?.GT && !(score > prev)) continue
          if (options?.LT && !(score < prev)) continue
          if (score !== prev) {
            this.stmts.zUpsert.run(this._db, k, value, score)
            changed++
          }
        }
      }
      if (!options?.XX && Number(this.stmts.zCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return options?.CH ? changed : added
    })
  }

  async zIncrBy(key, increment, member) {
    const k = toStr(key)
    const m = toStr(member)
    const delta = parseStrictFloat(increment)
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "zset", true)
      const row = this.stmts.zGetScore.get(this._db, k, m)
      const next = (row ? Number(row.score) : 0) + delta
      if (Number.isNaN(next)) throw new Error("ERR resulting score is not a number (NaN)")
      this.stmts.zUpsert.run(this._db, k, m, next)
      return next
    })
  }

  async zScore(key, member) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return null
    const row = this.stmts.zGetScore.get(this._db, k, toStr(member))
    return row === undefined ? null : Number(row.score)
  }

  async zmScore(key, members) {
    const list = [members].flat().map(toStr)
    const out = []
    for (const m of list) out.push(await this.zScore(key, m))
    return out
  }

  async zCard(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return 0
    return Number(this.stmts.zCard.get(this._db, k).c)
  }

  async zRank(key, member) {
    const k = toStr(key)
    const m = toStr(member)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return null
    const rows = this.stmts.zAllAsc.all(this._db, k)
    const idx = rows.findIndex(r => r.m === m)
    return idx === -1 ? null : idx
  }

  async zRevRank(key, member) {
    const k = toStr(key)
    const m = toStr(member)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return null
    const rows = this.stmts.zAllDesc.all(this._db, k)
    const idx = rows.findIndex(r => r.m === m)
    return idx === -1 ? null : idx
  }

  async zRem(key, ...members) {
    const k = toStr(key)
    const list = members.flat().map(toStr)
    if (!list.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "zset", false)
      if (!meta) return 0
      let removed = 0
      for (const m of list) {
        removed += Number(this.stmts.zDel.run(this._db, k, m).changes)
      }
      if (removed > 0 && Number(this.stmts.zCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  _zQuery(key, min, max, options = {}, withScores = false) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return []
    const rev = Boolean(options?.REV)
    const byScore = options?.BY === "SCORE"

    let selected
    if (byScore) {
      const rows = (rev ? this.stmts.zAllDesc : this.stmts.zAllAsc).all(this._db, k)
      const lowB = parseScoreBound(rev ? max : min)
      const highB = parseScoreBound(rev ? min : max)
      selected = rows.filter(r => {
        const sc = Number(r.score)
        const okLow = lowB.exclusive ? sc > lowB.val : sc >= lowB.val
        const okHigh = highB.exclusive ? sc < highB.val : sc <= highB.val
        return okLow && okHigh
      })
      if (options?.LIMIT) {
        const off = Math.max(0, parseStrictInt(options.LIMIT.offset ?? 0))
        const cnt = parseStrictInt(options.LIMIT.count ?? -1)
        selected = cnt < 0 ? selected.slice(off) : selected.slice(off, off + cnt)
      }
    } else {
      const rows = (rev ? this.stmts.zAllDesc : this.stmts.zAllAsc).all(this._db, k)
      const bounds = normalizeSliceBounds(rows.length, min, max)
      selected = bounds ? rows.slice(bounds[0], bounds[1] + 1) : []
    }

    return withScores
      ? selected.map(r => ({ value: r.m, score: Number(r.score) }))
      : selected.map(r => r.m)
  }

  async zRange(key, min, max, options) {
    return this._zQuery(key, min, max, options, false)
  }

  async zRangeWithScores(key, min, max, options) {
    return this._zQuery(key, min, max, options, true)
  }

  async zRevRange(key, start, stop) {
    return this._zQuery(key, start, stop, { REV: true }, false)
  }

  async zRevRangeWithScores(key, start, stop) {
    return this._zQuery(key, start, stop, { REV: true }, true)
  }

  async zRangeByScore(key, min, max, options = {}) {
    return this._zQuery(key, min, max, { ...options, BY: "SCORE" }, false)
  }

  async zRangeByScoreWithScores(key, min, max, options = {}) {
    return this._zQuery(key, min, max, { ...options, BY: "SCORE" }, true)
  }

  async zCount(key, min, max) {
    const res = this._zQuery(key, min, max, { BY: "SCORE" }, false)
    return res.length
  }

  async zRemRangeByRank(key, start, stop) {
    const members = this._zQuery(key, start, stop, {}, false)
    return members.length ? this.zRem(key, members) : 0
  }

  async zRemRangeByScore(key, min, max) {
    const members = this._zQuery(key, min, max, { BY: "SCORE" }, false)
    return members.length ? this.zRem(key, members) : 0
  }

  _zPop(key, isMax, count) {
    const k = toStr(key)
    const hasCount = count !== undefined
    const n = hasCount ? Math.max(0, parseStrictInt(count)) : 1
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "zset", false)
      if (!meta) return hasCount ? [] : null
      const rows = (isMax ? this.stmts.zAllDesc : this.stmts.zAllAsc).all(this._db, k).slice(0, n)
      if (!rows.length) return hasCount ? [] : null
      for (const r of rows) this.stmts.zDel.run(this._db, k, r.m)
      if (Number(this.stmts.zCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      const items = rows.map(r => ({ value: r.m, score: Number(r.score) }))
      return hasCount ? items : items[0]
    })
  }

  async zPopMin(key, count) {
    return this._zPop(key, false, count)
  }

  async zPopMax(key, count) {
    return this._zPop(key, true, count)
  }

  async zScan(key, cursor = 0, options = {}) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return { cursor: 0, members: [] }
    const offset = Math.max(0, parseStrictInt(cursor || 0))
    const re = globToRegExp(options?.MATCH ?? options?.match ?? "*")
    const count = Math.max(1, parseStrictInt(options?.COUNT ?? options?.count ?? 10))
    const all = this.stmts.zAllAsc
      .all(this._db, k)
      .filter(r => !re || re.test(r.m))
      .map(r => ({ value: r.m, score: Number(r.score) }))
    return {
      cursor: offset + count < all.length ? offset + count : 0,
      members: all.slice(offset, offset + count),
    }
  }

  multi() {
    const client = this._proxy ?? this
    const queue = []
    return new Proxy(
      {
        async exec() {
          const results = []
          let txOpened = false
          const engine = client._engine
          const depth = engine.txDepth
          const sp = `rk_multi_${depth}`
          engine.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`)
          engine.txDepth++
          txOpened = true
          try {
            for (const [methodName, args] of queue) {
              const fn = client[methodName]
              if (typeof fn !== "function") {
                throw new Error(`ERR unknown command '${String(methodName)}'`)
              }
              results.push(await fn.apply(client, args))
            }
            engine.txDepth--
            txOpened = false
            engine.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${sp}`)
            return results
          } catch (err) {
            if (txOpened) {
              engine.txDepth--
              try {
                engine.db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`)
              } catch {}
            }
            throw err
          }
        },
        async execAsPipeline() {
          return this.exec()
        },
        discard() {
          queue.length = 0
          return "OK"
        },
      },
      {
        get(target, prop, receiver) {
          if (prop in target || typeof prop === "symbol") {
            return Reflect.get(target, prop, receiver)
          }
          return (...args) => {
            queue.push([prop, args])
            return receiver
          }
        },
      },
    )
  }

  async publish(channel, message) {
    const ch = toStr(channel)
    const msg = toStr(message)
    const payload = { channel: ch, message: msg }
    const count =
      GLOBAL_PUBSUB_BUS.listenerCount(`ch:${ch}`) + GLOBAL_PUBSUB_BUS.listenerCount("pmessage")
    GLOBAL_PUBSUB_BUS.emit(`ch:${ch}`, msg, ch)
    GLOBAL_PUBSUB_BUS.emit("pmessage", payload)
    return count
  }

  async subscribe(channels, listener) {
    for (const rawCh of [channels].flat()) {
      const ch = toStr(rawCh)
      const handler = (msg, c) => listener(msg, c)
      this._subs.set(ch, handler)
      GLOBAL_PUBSUB_BUS.on(`ch:${ch}`, handler)
    }
  }

  async pSubscribe(patterns, listener) {
    for (const rawPat of [patterns].flat()) {
      const pat = toStr(rawPat)
      const re = globToRegExp(pat)
      const handler = ({ channel, message }) => {
        if (!re || re.test(channel)) listener(message, channel, pat)
      }
      this._psubs.set(pat, handler)
      GLOBAL_PUBSUB_BUS.on("pmessage", handler)
    }
  }

  async unsubscribe(channels) {
    const list = channels === undefined ? [...this._subs.keys()] : [channels].flat().map(toStr)
    for (const ch of list) {
      const h = this._subs.get(ch)
      if (h) {
        GLOBAL_PUBSUB_BUS.off(`ch:${ch}`, h)
        this._subs.delete(ch)
      }
    }
  }

  async pUnsubscribe(patterns) {
    const list = patterns === undefined ? [...this._psubs.keys()] : [patterns].flat().map(toStr)
    for (const pat of list) {
      const h = this._psubs.get(pat)
      if (h) {
        GLOBAL_PUBSUB_BUS.off("pmessage", h)
        this._psubs.delete(pat)
      }
    }
  }

  async _unsubscribeAll() {
    await this.unsubscribe()
    await this.pUnsubscribe()
  }

  async sendCommand(rawArgs, { rawResp = false } = {}) {
    if (!Array.isArray(rawArgs) || !rawArgs.length) {
      throw new Error("ERR empty command")
    }
    const cmd = toStr(rawArgs[0]).toUpperCase()
    const args = rawArgs.slice(1)
    const boolOut = v => (rawResp ? (v ? 1 : 0) : Boolean(v))

    switch (cmd) {
      case "PING":
        return this.ping(args[0])
      case "ECHO":
        return this.echo(args[0] ?? "")
      case "SELECT":
        return this.select(args[0])
      case "SAVE":
      case "BGSAVE":
        return this.save()
      case "FLUSHDB":
        return this.flushDb()
      case "FLUSHALL":
        return this.flushAll()
      case "DBSIZE":
        return this.dbSize()
      case "INFO":
        return this.info()
      case "TIME":
        return this.time()
      case "COMMAND":
        return []
      case "QUIT":
        return "OK"
      case "TYPE":
        return this.type(args[0])
      case "GET":
        return this.get(args[0])
      case "SET":
        return this.set(args[0], args[1], ...args.slice(2))
      case "SETEX":
        return this.setEx(args[0], args[1], args[2])
      case "PSETEX":
        return this.pSetEx(args[0], args[1], args[2])
      case "SETNX":
        return boolOut(await this.setNX(args[0], args[1]))
      case "GETDEL":
        return this.getDel(args[0])
      case "GETSET":
        return this.getSet(args[0], args[1])
      case "MGET":
        return this.mGet(args)
      case "MSET":
        return this.mSet(...args)
      case "MSETNX":
        return boolOut(await this.mSetNX(...args))
      case "INCR":
        return this.incr(args[0])
      case "INCRBY":
        return this.incrBy(args[0], args[1])
      case "INCRBYFLOAT":
        return this.incrByFloat(args[0], args[1])
      case "DECR":
        return this.decr(args[0])
      case "DECRBY":
        return this.decrBy(args[0], args[1])
      case "APPEND":
        return this.append(args[0], args[1])
      case "STRLEN":
        return this.strLen(args[0])
      case "GETRANGE":
        return this.getRange(args[0], args[1], args[2])
      case "SETRANGE":
        return this.setRange(args[0], args[1], args[2])
      case "DEL":
      case "UNLINK":
        return this.del(args)
      case "EXISTS":
        return this.exists(args)
      case "EXPIRE":
        return boolOut(await this.expire(args[0], args[1], args[2]))
      case "PEXPIRE":
        return boolOut(await this.pExpire(args[0], args[1], args[2]))
      case "EXPIREAT":
        return boolOut(await this.expireAt(args[0], args[1], args[2]))
      case "PEXPIREAT":
        return boolOut(await this.pExpireAt(args[0], args[1], args[2]))
      case "PERSIST":
        return boolOut(await this.persist(args[0]))
      case "TTL":
        return this.ttl(args[0])
      case "PTTL":
        return this.pTTL(args[0])
      case "KEYS":
        return this.keys(args[0] ?? "*")
      case "SCAN": {
        const opts = {}
        for (let i = 1; i < args.length; i += 2) {
          const flag = toStr(args[i]).toUpperCase()
          if (flag === "MATCH") opts.MATCH = toStr(args[i + 1])
          else if (flag === "COUNT") opts.COUNT = parseStrictInt(args[i + 1])
          else if (flag === "TYPE") opts.TYPE = toStr(args[i + 1])
        }
        const reply = await this.scan(args[0], opts)
        return [String(reply.cursor), reply.keys]
      }
      case "RENAME":
        return this.rename(args[0], args[1])
      case "RENAMENX":
        return boolOut(await this.renameNX(args[0], args[1]))
      case "HSET":
        return this.hSet(args[0], ...args.slice(1))
      case "HMSET":
        return this.hmSet(args[0], ...args.slice(1))
      case "HSETNX":
        return boolOut(await this.hSetNX(args[0], args[1], args[2]))
      case "HGET":
        return this.hGet(args[0], args[1])
      case "HSTRLEN":
        return this.hStrLen(args[0], args[1])
      case "HMGET":
        return this.hmGet(args[0], args.slice(1))
      case "HGETALL": {
        const obj = await this.hGetAll(args[0])
        if (!rawResp) return obj
        const flat = []
        for (const [f, v] of Object.entries(obj)) flat.push(f, v)
        return flat
      }
      case "HDEL":
        return this.hDel(args[0], args.slice(1))
      case "HEXISTS":
        return boolOut(await this.hExists(args[0], args[1]))
      case "HKEYS":
        return this.hKeys(args[0])
      case "HVALS":
        return this.hVals(args[0])
      case "HLEN":
        return this.hLen(args[0])
      case "HINCRBY":
        return this.hIncrBy(args[0], args[1], args[2])
      case "HINCRBYFLOAT":
        return this.hIncrByFloat(args[0], args[1], args[2])
      case "LPUSH":
        return this.lPush(args[0], args.slice(1))
      case "RPUSH":
        return this.rPush(args[0], args.slice(1))
      case "LPOP":
        return this.lPop(args[0], args[1])
      case "RPOP":
        return this.rPop(args[0], args[1])
      case "LRANGE":
        return this.lRange(args[0], args[1], args[2])
      case "LLEN":
        return this.lLen(args[0])
      case "LINDEX":
        return this.lIndex(args[0], args[1])
      case "LSET":
        return this.lSet(args[0], args[1], args[2])
      case "LTRIM":
        return this.lTrim(args[0], args[1], args[2])
      case "LREM":
        return this.lRem(args[0], args[1], args[2])
      case "SADD":
        return this.sAdd(args[0], args.slice(1))
      case "SREM":
        return this.sRem(args[0], args.slice(1))
      case "SMEMBERS":
        return this.sMembers(args[0])
      case "SISMEMBER":
        return boolOut(await this.sIsMember(args[0], args[1]))
      case "SCARD":
        return this.sCard(args[0])
      case "SPOP":
        return this.sPop(args[0], args[1])
      case "SRANDMEMBER":
        return this.sRandMember(args[0], args[1])
      case "SMOVE":
        return boolOut(await this.sMove(args[0], args[1], args[2]))
      case "SINTER":
        return this.sInter(args)
      case "SUNION":
        return this.sUnion(args)
      case "SDIFF":
        return this.sDiff(args)
      case "ZADD": {
        const opts = {}
        let idx = 1
        while (idx < args.length) {
          const flag = toStr(args[idx]).toUpperCase()
          if (["NX", "XX", "GT", "LT", "CH", "INCR"].includes(flag)) {
            opts[flag] = true
            idx++
          } else {
            break
          }
        }
        const members = []
        for (; idx + 1 < args.length; idx += 2) {
          members.push({ score: parseStrictFloat(args[idx]), value: toStr(args[idx + 1]) })
        }
        const res = await this.zAdd(args[0], members, opts)
        return rawResp && opts.INCR ? String(res) : res
      }
      case "ZREM":
        return this.zRem(args[0], args.slice(1))
      case "ZSCORE": {
        const sc = await this.zScore(args[0], args[1])
        return sc === null ? null : rawResp ? String(sc) : sc
      }
      case "ZINCRBY": {
        const sc = await this.zIncrBy(args[0], args[1], args[2])
        return rawResp ? String(sc) : sc
      }
      case "ZCARD":
        return this.zCard(args[0])
      case "ZCOUNT":
        return this.zCount(args[0], args[1], args[2])
      case "ZRANK":
        return this.zRank(args[0], args[1])
      case "ZREVRANK":
        return this.zRevRank(args[0], args[1])
      case "ZRANGE":
      case "ZREVRANGE": {
        const opts = cmd === "ZREVRANGE" ? { REV: true } : {}
        let withScores = false
        for (let i = 3; i < args.length; i++) {
          const flag = toStr(args[i]).toUpperCase()
          if (flag === "WITHSCORES") withScores = true
          else if (flag === "REV") opts.REV = true
          else if (flag === "BYSCORE") opts.BY = "SCORE"
          else if (flag === "LIMIT") {
            opts.LIMIT = { offset: parseStrictInt(args[++i]), count: parseStrictInt(args[++i]) }
          }
        }
        if (!withScores) return this.zRange(args[0], args[1], args[2], opts)
        const items = await this.zRangeWithScores(args[0], args[1], args[2], opts)
        if (!rawResp) return items
        const flat = []
        for (const it of items) flat.push(it.value, String(it.score))
        return flat
      }
      default:
        throw new Error(`ERR unsupported command '${cmd}' in node:sqlite shim`)
    }
  }
}

const PROTO_METHOD_MAP = new Map()
for (const name of Object.getOwnPropertyNames(SqliteRedisClient.prototype)) {
  if (name !== "constructor" && !name.startsWith("_")) {
    PROTO_METHOD_MAP.set(name.toLowerCase(), name)
  }
}

export function wrapClientProxy(client) {
  const proxy = new Proxy(client, {
    get(target, prop) {
      if (prop === "constructor") return target.constructor
      if (typeof prop === "string") {
        if (prop in target) {
          const val = target[prop]
          return typeof val === "function" ? val.bind(target) : val
        }
        const canonical = PROTO_METHOD_MAP.get(prop.toLowerCase())
        if (canonical) {
          return target[canonical].bind(target)
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === "function" ? val.bind(target) : val
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    },
  })
  client._proxy = proxy
  return proxy
}

const SIMPLE_STRING_REPLIES = new Set([
  "OK",
  "PONG",
  "QUEUED",
  "none",
  "string",
  "hash",
  "list",
  "set",
  "zset",
])

const SIMPLE_STRING_COMMANDS = new Set([
  "PING",
  "SET",
  "SETEX",
  "PSETEX",
  "MSET",
  "HMSET",
  "SELECT",
  "SAVE",
  "BGSAVE",
  "FLUSHDB",
  "FLUSHALL",
  "LSET",
  "LTRIM",
  "RENAME",
  "TYPE",
  "QUIT",
  "AUTH",
])

function encodeResp2(val, cmdUpper = "") {
  if (val === null || val === undefined) return "$-1\r\n"
  if (typeof val === "number") return `:${Math.trunc(val)}\r\n`
  if (typeof val === "boolean") return `:${val ? 1 : 0}\r\n`
  if (typeof val === "string") {
    if (SIMPLE_STRING_REPLIES.has(val) && SIMPLE_STRING_COMMANDS.has(cmdUpper)) {
      return `+${val}\r\n`
    }
    const len = Buffer.byteLength(val, "utf8")
    return `$${len}\r\n${val}\r\n`
  }
  if (Array.isArray(val)) {
    let out = `*${val.length}\r\n`
    for (const item of val) out += encodeResp2(item)
    return out
  }
  return encodeResp2(String(val))
}

function parseOneResp2Frame(buf, offset = 0) {
  if (offset >= buf.length) return null
  const nl = buf.indexOf(0x0a, offset)
  if (nl === -1) return null
  const lineEnd = nl > offset && buf[nl - 1] === 0x0d ? nl - 1 : nl
  const firstByte = buf[offset]

  if (firstByte !== 0x2a) {
    const line = buf.subarray(offset, lineEnd).toString("utf8").trim()
    if (!line) return { args: [], nextOffset: nl + 1 }
    return { args: line.split(/\s+/), nextOffset: nl + 1 }
  }

  const count = Number(buf.subarray(offset + 1, lineEnd).toString("ascii"))
  if (!Number.isInteger(count) || count < 0) {
    throw new Error("Protocol error: invalid multibulk length")
  }
  let pos = nl + 1
  const args = []
  for (let i = 0; i < count; i++) {
    if (pos >= buf.length) return null
    if (buf[pos] !== 0x24) throw new Error("Protocol error: expected '$'")
    const bnl = buf.indexOf(0x0a, pos)
    if (bnl === -1) return null
    const bLineEnd = bnl > pos && buf[bnl - 1] === 0x0d ? bnl - 1 : bnl
    const byteLen = Number(buf.subarray(pos + 1, bLineEnd).toString("ascii"))
    const dataStart = bnl + 1
    const dataEnd = dataStart + byteLen
    if (dataEnd + 2 > buf.length) return null
    args.push(buf.subarray(dataStart, dataEnd).toString("utf8"))
    pos = dataEnd + 2
  }
  return { args, nextOffset: pos }
}

function startResp2Server(engine, { host = "127.0.0.1", port = 6379, password = "", db = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      const session = new SqliteRedisClient(engine, { database: db, ownsEngine: false })
      let authed = !password
      let rxBuf = Buffer.alloc(0)
      let chain = Promise.resolve()

      socket.on("data", chunk => {
        rxBuf = Buffer.concat([rxBuf, chunk])
        while (rxBuf.length > 0) {
          let frame
          try {
            frame = parseOneResp2Frame(rxBuf, 0)
          } catch (err) {
            socket.write(`-ERR ${err.message}\r\n`)
            rxBuf = Buffer.alloc(0)
            break
          }
          if (!frame) break
          rxBuf = rxBuf.subarray(frame.nextOffset)
          if (!frame.args.length) continue

          const args = frame.args
          chain = chain.then(async () => {
            if (socket.destroyed) return
            const cmdUpper = args[0].toUpperCase()
            try {
              if (cmdUpper === "AUTH") {
                const pass = args.length > 2 ? args[2] : args[1]
                if (password && pass !== String(password)) {
                  socket.write("-WRONGPASS invalid username-password pair\r\n")
                  return
                }
                authed = true
                socket.write("+OK\r\n")
                return
              }
              if (cmdUpper === "HELLO") {
                socket.write("-NOPROTO sorry this protocol version is not supported\r\n")
                return
              }
              if (!authed) {
                socket.write("-NOAUTH Authentication required.\r\n")
                return
              }
              if (cmdUpper === "CLIENT") {
                socket.write("+OK\r\n")
                return
              }
              const res = await session.sendCommand(args, { rawResp: true })
              socket.write(encodeResp2(res, cmdUpper))
              if (cmdUpper === "QUIT") socket.end()
            } catch (err) {
              const msg = String(err?.message || err).replace(/[\r\n]+/g, " ")
              socket.write(
                msg.startsWith("WRONGTYPE") || msg.startsWith("ERR")
                  ? `-${msg}\r\n`
                  : `-ERR ${msg}\r\n`,
              )
            }
          })
        }
      })

      socket.on("close", () => {
        session._unsubscribeAll().catch(() => {})
      })
      socket.on("error", () => {})
    })

    server.once("error", reject)
    server.listen(port, host, () => {
      server.off("error", reject)
      server.unref?.()
      resolve(server)
    })
  })
}

export async function createSqliteRedisClient(options = {}) {
  const SqliteDB = await resolveSqliteConstructor(options.SqliteDatabase)
  const filePath =
    options.file ?? options.sqlitePath ?? path.resolve(process.cwd(), "data", "redis.sqlite")
  const engine = new SqliteRedisEngine(SqliteDB, filePath)
  const client = wrapClientProxy(
    new SqliteRedisClient(engine, {
      ...options,
      database: options.database ?? options.db ?? 0,
      ownsEngine: true,
    }),
  )
  if (options.listen) {
    client.tcpServer = await startResp2Server(engine, {
      host: options.socket?.host ?? options.host ?? "127.0.0.1",
      port: Number(options.socket?.port ?? options.port ?? 6379),
      password: options.password ?? "",
      db: options.database ?? options.db ?? 0,
    })
  }
  return client
}
