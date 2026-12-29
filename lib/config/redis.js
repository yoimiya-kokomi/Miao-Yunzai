import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import cfg from "./config.js"
import { createSqliteRedisClient, hasNodeSqlite } from "./sqlite-redis.js"

/**
 * 初始化全局 redis 客户端（默认使用内置 node:sqlite，支持配置切换外部 Redis）
 */
export default async function redisInit() {
  const rc = cfg.redis ?? {}
  let driver = String(rc.driver ?? "sqlite").toLowerCase()

  if (driver !== "redis") {
    if (await hasNodeSqlite()) {
      return (global.redis = await new SqliteRedis(rc).connect())
    }
    Bot.makeLog(
      "warn",
      `当前 Node.js (${process.version}) 不支持内置 node:sqlite，已自动回退至外部 Redis 连接`,
      "Redis",
    )
    driver = "redis"
  }

  return (global.redis = await new Redis(
    {
      socket: {
        host: rc.host,
        port: rc.port,
      },
      username: rc.username,
      password: rc.password,
      database: rc.db,
    },
    true,
  ).connect())
}

export class SqliteRedis {
  constructor(rc = {}) {
    this.rc = rc
    this.redis = null
  }

  async connect() {
    if (this.redis) return this.redis
    const relPath = this.rc.sqlitePath || "data/db/redis.sqlite"
    const sqliteFile = path.resolve(relPath)
    const dbIdx = Number(this.rc.db ?? 0) || 0
    const host = this.rc.host || "127.0.0.1"
    const port = Number(this.rc.port || 6379)

    if (this.rc.autoMigrate !== false && !fs.existsSync(sqliteFile)) {
      const { migrateRedisToSqlite, probeExternalRedis } = await import("../tools/redis-migrate.js")
      if (await probeExternalRedis({ host, port, timeoutMs: 600 })) {
        try {
          const summary = await migrateRedisToSqlite({
            host,
            port,
            username: this.rc.username || "",
            password: this.rc.password || "",
            db: dbIdx,
            out: sqliteFile,
            silent: true,
            connectTimeoutMs: 1500,
            SqliteDatabase: this.rc.SqliteDatabase,
          })
          if (summary.totalMigrated > 0) {
            Bot.makeLog(
              "info",
              `检测到现有 Redis 服务数据，已自动无损迁移 ${summary.totalMigrated} 个键值至 ${logger.cyan(relPath)}`,
              "Redis",
            )
          }
        } catch (err) {
          Bot.makeLog("debug", ["首次自动迁移跳过", err?.message || err], "Redis")
        }
      }
    }

    Bot.makeLog("info", `正在加载内置 SQLite 缓存 ${logger.cyan(`${relPath}/${dbIdx}`)}`, "Redis")
    this.redis = await createSqliteRedisClient({
      socket: { host, port },
      username: this.rc.username,
      password: this.rc.password,
      database: dbIdx,
      file: sqliteFile,
      listen: Boolean(this.rc.listen),
      SqliteDatabase: this.rc.SqliteDatabase,
    })
    this.redis.class = this

    if (this.redis.tcpServer) {
      const addr = this.redis.tcpServer.address()
      Bot.makeLog(
        "info",
        `已开启本地 RESP2 TCP 兼容监听 ${logger.cyan(`redis://${addr.address}:${addr.port}/${dbIdx}`)}`,
        "Redis",
      )
    }

    return this.redis
  }
}

export class Redis {
  constructor(opts, exit) {
    Bot.makeLog(
      "info",
      `正在连接 ${logger.cyan(`redis://${opts.socket.host}:${opts.socket.port}/${opts.database}`)}`,
      "Redis",
    )
    this.opts = opts
    this.exit = exit
    this.redis = null
  }

  async _ensureClient() {
    if (!this.redis) {
      const { createClient } = await import("redis")
      this.redis = createClient(this.opts)
      this.redis.class = this
    }
    return this.redis
  }

  async connect(force) {
    if (this.lock && !force) return
    this.lock = true

    await this._ensureClient()
    try {
      await this.redis.connect()
    } catch (err) {
      await this.redis.disconnect().catch(err => Bot.makeLog("error", err, "Redis"))
      this.err = err
      if (!force) return this.start()
      return false
    }

    for (let i = 0; i < 15; i++) {
      try {
        const id = Date.now().toString(36)
        if ((await this.redis.ping(id)) === id) break
      } catch (err) {
        Bot.makeLog("error", err, "Redis")
      }
      await Bot.sleep(1000)
    }

    this.lock = false
    return this.redis.once("error", this.onerror)
  }

  async start() {
    if (this.opts.socket.host !== "127.0.0.1") {
      Bot.makeLog("error", ["连接错误，请确认连接地址正确", this.err], "Redis")
      if (this.exit) await Bot.exit()
      return false
    }

    const cmd = [cfg.redis.path, "--port", this.opts.socket.port, ...(await this.aarch64())]
    Bot.makeLog("info", ["正在启动", logger.cyan(cmd.join(" "))], "Redis")
    const redisProcess = spawn(cmd[0], cmd.slice(1))
      .on("error", err => {
        Bot.makeLog("error", ["启动错误", err], "Redis")
        redisProcess.exit = true
      })
      .on("exit", () => (redisProcess.exit = true))
    redisProcess.stdout.on("data", data => Bot.makeLog("info", Bot.String(data).trim(), "Redis"))
    redisProcess.stderr.on("data", data => Bot.makeLog("error", Bot.String(data).trim(), "Redis"))
    this.redis.process = redisProcess

    for (let i = 0; i < 15; i++) {
      await Bot.sleep(1000)
      if (redisProcess.exit) break
      const ret = await this.connect(true)
      if (ret) return ret
    }

    Bot.makeLog("error", ["连接错误", this.err], "Redis")
    redisProcess.kill()
    if (this.exit) await Bot.exit()
    return false
  }

  onerror = async err => {
    Bot.makeLog("error", err, "Redis")
    await this.redis.disconnect().catch(err => Bot.makeLog("error", err, "Redis"))
    if (this.redis.process) this.redis.process.kill()
    return this.connect()
  }

  async aarch64() {
    if (process.platform === "win32" || process.arch !== "arm64") return []
    /** 判断redis版本 */
    let v = await Bot.exec(`"${cfg.redis.path}" -v`)
    if (v.stdout?.match) {
      v = v.stdout.match(/v=(\d)./)
      /** 忽略arm警告 */
      if (v && v[1] >= 6) return ["--ignore-warnings", "ARM64-COW-BUG"]
    }
    return []
  }
}
