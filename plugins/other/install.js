import { Restart } from "./restart.js"

let insing = false
const list = {
  Atlas: "https://gitee.com/Nwflower/atlas",
  genshin: "https://git.trss.me/Yunzai-genshin",
  "DF-Plugin": "https://gitee.com/DenFengLai/DF-Plugin",
  "ws-plugin": "https://gitee.com/xiaoye12123/ws-plugin",
  "TRSS-Plugin": "https://git.trss.me/TRSS-Plugin",
  "miao-plugin": "https://gitcode.com/TimeRainStarSky/miao-plugin.git",
  "Philia-Plugin": "https://org.trss.me/Yunzai-Philia-Plugin",
  "Guoba-Plugin": "https://gitee.com/guoba-yunzai/guoba-plugin",
  "yenai-plugin": "https://gitee.com/yeyang52/yenai-plugin",
  "flower-plugin": "https://gitee.com/Nwflower/flower-plugin",
  "xianyu-plugin": "https://gitee.com/suancaixianyu/xianyu-plugin",
  "earth-k-plugin": "https://gitee.com/SmallK111407/earth-k-plugin",
  "useless-plugin": "https://gitee.com/SmallK111407/useless-plugin",
  "StarRail-plugin": "https://gitee.com/hewang1an/StarRail-plugin",
  "xiaoyao-cvs-plugin": "https://gitcode.com/TimeRainStarSky/xiaoyao-cvs-plugin.git",
  "trss-xianxin-plugin": "https://gitee.com/snowtafir/xianxin-plugin",
  "Telegram-Plugin": "https://git.trss.me/Yunzai-Telegram-Plugin",
  "Discord-Plugin": "https://git.trss.me/Yunzai-Discord-Plugin",
  "WeChat-Plugin": "https://git.trss.me/Yunzai-WeChat-Plugin",
  "QQBot-Plugin": "https://git.trss.me/Yunzai-QQBot-Plugin",
  "Route-Plugin": "https://git.trss.me/Yunzai-Route-Plugin",
  "ICQQ-Plugin": "https://git.trss.me/Yunzai-ICQQ-Plugin",
  "KOOK-Plugin": "https://git.trss.me/Yunzai-KOOK-Plugin",
  "Secluded-Plugin": "https://github.com/Lovely02Y/Secluded-Adapter",
}
const map = {}
for (const i in list) map[i.toLowerCase().replace(/-plugin$/, "")] = i
const installReg = new RegExp(`^#安装(插件|${Object.keys(map).join("|")})(?:-plugin)?$`, "i")

export class install extends plugin {
  constructor() {
    super({
      name: "安装插件",
      dsc: "#安装插件 #安装TRSS-Plugin",
      event: "message",
      priority: -Infinity,
      rule: [
        {
          reg: installReg,
          fnc: "install",
          permission: "master",
        },
      ],
    })
  }

  async install() {
    if (insing) {
      await this.reply("正在安装，请稍候再试")
      return false
    }

    const key = installReg.exec(this.e.msg)?.[1]
    if (!key) return false

    if (key == "插件") {
      let msg = "\n"
      for (const i in list) if (!(await Bot.fsStat(`plugins/${i}`))) msg += `${i}\n`

      if (msg == "\n") msg = "暂无可安装插件"
      else msg = `可安装插件列表：${msg}发送 #安装+插件名 进行安装`

      await this.reply(msg)
      return true
    }

    const name = map[key.toLowerCase()]
    const path = `plugins/${name}`
    if (await Bot.fsStat(path)) {
      await this.reply(`${name} 插件已安装`)
      return false
    }
    return this.runInstall(name, list[name], path)
  }

  async runInstall(name, url, path) {
    logger.mark(`${this.e.logFnc} 开始安装 ${name} 插件`)
    await this.reply(`开始安装 ${name} 插件`)

    insing = true
    const ret = await Bot.exec(`git clone --depth 1 --single-branch "${url}" "${path}"`)
    if (await Bot.fsStat(`${path}/package.json`)) await Bot.exec("pnpm install")
    insing = false

    if (ret.error) {
      logger.mark(`${this.e.logFnc} ${name} 插件安装错误`)
      this.gitErr(name, ret.error.message, ret.stdout)
      return false
    }
    return this.restart()
  }

  gitErrUrl(error) {
    return error
      .replace(/(Cloning into|正克隆到)\s*'.+?'/g, "")
      .match(/'(.+?)'/g)[0]
      .replace(/'(.+?)'/, "$1")
  }

  async gitErr(name, error, stdout) {
    if (/unable to access|无法访问/.test(error))
      await this.reply(`远程仓库连接错误：${this.gitErrUrl(error)}`)
    else if (
      /not found|未找到|does not (exist|appear)|不存在|Authentication failed|鉴权失败/.test(error)
    )
      await this.reply(`远程仓库地址错误：${this.gitErrUrl(error)}`)
    else await this.reply(`${name} 插件安装错误\n${error}\n${stdout}`)
  }

  restart() {
    return new Restart(this.e).restart()
  }
}
