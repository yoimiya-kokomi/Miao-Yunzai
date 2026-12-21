/** 导入plugin */
import plugin from "../../../lib/plugins/plugin.js"
import gsCfg from "../model/gsCfg.js"
import common from "../../../lib/common/common.js"
import lodash from "lodash"
import fs from "node:fs"
import fetch from "node-fetch"

gsCfg.cpCfg("mys", "set")

/**
 * Modify By: ifeng0188
 * 1.增加多个来源的攻略图
 * 2.优化获取攻略图逻辑，更改为对比图片大小来寻找
 * 3.增加攻略说明、设置默认攻略功能
 *
 * 从拓展插件更新
 * 作者：曉K 更新：🌌
 */

export class strategy extends plugin {
  constructor() {
    super({
      name: "米游社攻略",
      dsc: "米游社攻略图",
      event: "message",
      priority: 50,
      rule: [
        {
          reg: "^#?(更新)?\\S+攻略([1-7])?$",
          fnc: "strategy",
        },
        {
          reg: "^#?攻略(说明|帮助)?$",
          fnc: "strategy_help",
        },
        {
          reg: "^#?设置默认攻略([1-7])?$",
          fnc: "strategy_setting",
        },
      ],
    })

    this.set = gsCfg.getConfig("mys", "set")

    this.path = "./temp/strategy"

    this.url =
      "https://bbs-api.mihoyo.com/post/wapi/getPostFullInCollection?&gids=2&order_type=2&collection_id="
    this.collection_id = [
      [],
      // 来源：西风驿站
      [2319292, 2319293, 2319295, 2319296, 2319299, 2319294, 2319298, 642956],
      // 来源：原神观测枢
      [813033],
      // 来源：派蒙喵喵屋
      [341284],
      // 来源：OH是姜姜呀(需特殊处理)
      [341523],
      // 来源：曉K → 废物一个
      [1582613],
      // 来源：坤易
      [22148],
      // 来源：婧枫赛赛
      [1812949],
    ]

    this.source = ["西风驿站", "原神观测枢", "派蒙喵喵屋", "OH是姜姜呀", "曉K", "坤易", "婧枫赛赛"]

    this.oss =
      "?x-oss-process=image//resize,s_1200/quality,q_90/auto-orient,0/interlace,1/format,jpg"

    /** 兜底：米游社搜索接口（合集接口只返回前20篇，新角色攻略帖会被挤出，故用搜索兜底） */
    this.searchUrl = "https://bbs-api.miyoushe.com/post/wapi/searchPosts"
    /** 攻略图优先作者UID：西风驿站/猫冬=74019947，其余可按来源扩展 */
    this.preferUid = ["74019947"]
  }

  /** 初始化创建配置文件 */
  async init() {
    if (!fs.existsSync(this.path)) {
      fs.mkdirSync(this.path)
    }
    /** 初始化子目录 */
    for (let subId of [1, 2, 3, 4, 5, 6, 7]) {
      let path = this.path + "/" + subId
      if (!fs.existsSync(path)) {
        fs.mkdirSync(path)
      }
    }
  }

  /** #心海攻略 */
  async strategy() {
    let match = /^#?(更新)?(\S+)攻略([1-7])?$/.exec(this.e.msg)

    // let isUpdate = !!this.e.msg.includes('更新')
    let isUpdate = !!match[1]
    let roleName = match[2]
    let group = match[3] ? match[3] : this.set.defaultSource

    let role = gsCfg.getRole(roleName)

    if (!role) return false

    /** 主角特殊处理 */
    if (["10000005", "10000007", "20000000"].includes(String(role.roleId))) {
      let travelers = ["风主", "岩主", "雷主", "草主", "水主", "火主", "冰主"]
      if (!travelers.includes(role.alias)) {
        let msg = "请选择："
        for (let sub of travelers) {
          msg += `${sub}攻略${group}、`
        }
        msg = msg.substring(0, msg.lastIndexOf("、"))
        await this.e.reply(msg)
        return
      } else {
        role.name = role.alias
      }
    }

    this.sfPath = `${this.path}/${group}/${role.name}.jpg`
    let button = []
    for (const i of [1, 2, 3, 4, 5, 6, 7])
      button.push({ text: String(i), callback: `#${role.name}攻略${i}` })
    button = segment.button(button)

    if (fs.existsSync(this.sfPath) && !isUpdate) {
      await this.e.reply([segment.image(`file://${this.sfPath}`), button])
      return
    }

    if (await this.getImg(role.name, group)) {
      await this.e.reply([segment.image(`file://${this.sfPath}`), button])
    }
  }

  /** #攻略帮助 */
  async strategy_help() {
    await this.e.reply(
      "攻略帮助:\n#心海攻略[1234567]\n#更新早柚攻略[1234567]\n#设置默认攻略[1234567]\n示例: 心海攻略4\n\n攻略来源:\n1——西风驿站\n2——原神观测枢\n3——派蒙喵喵屋\n4——OH是姜姜呀\n5——曉K\n6——坤易\n7——婧枫赛赛(角色配队一图流)",
    )
  }

  /** #设置默认攻略1 */
  async strategy_setting() {
    let match = /^#?设置默认攻略([1-7])?$/.exec(this.e.msg)
    let set = "./plugins/genshin/config/mys.set.yaml"
    let config = fs.readFileSync(set, "utf8")
    let num = Number(match[1])
    if (isNaN(num)) {
      await this.e.reply("默认攻略设置方式为: \n#设置默认攻略[1234567] \n 请增加数字1-7其中一个")
      return
    }
    config = config.replace(/defaultSource: [1-7]/g, "defaultSource: " + num)
    fs.writeFileSync(set, config, "utf8")

    await this.e.reply("默认攻略已设置为: " + match[1])
  }

  /** 下载攻略图 */
  async getImg(name, group) {
    let msyRes = []
    this.collection_id[group].forEach(id => msyRes.push(this.getData(this.url + id)))

    try {
      msyRes = await Promise.all(msyRes)
    } catch (error) {
      this.e.reply("暂无攻略数据，请稍后再试")
      logger.error(`米游社接口报错：${error}}`)
      return false
    }

    let posts = lodash.flatten(lodash.map(msyRes, item => item.data.posts))
    let url
    for (let val of posts) {
      /** 攻略图个别来源特殊处理 */
      if (group == 4) {
        if (val.post.structured_content.includes(name + "】")) {
          let content = val.post.structured_content.replace(/\\\/\{\}/g, "")
          let pattern = new RegExp(name + '】.*?image\\\\?":\\\\?"(.*?)\\\\?"') // 常驻角色兼容
          let imgId = pattern.exec(content)[1]
          for (let image of val.image_list) {
            if (image.image_id == imgId) {
              url = image.url
              break
            }
          }
          break
        }
      } else {
        if (val.post.subject.includes(name)) {
          let max = 0
          val.image_list.forEach((v, i) => {
            if (Number(v.size) >= Number(val.image_list[max].size)) max = i
          })
          url = val.image_list[max].url
          break
        }
      }
    }

    /** 合集前20篇未命中时，用米游社搜索接口分页兜底 */
    if (!url) {
      url = await this.searchImgByName(name)
    }

    if (!url) {
      this.e.reply([
        `暂无${name}攻略（${this.source[group - 1]}）\n请尝试其他的攻略来源查询\n#攻略帮助，查看说明`,
        segment.button([{ text: "攻略帮助", callback: "#攻略帮助" }]),
      ])
      return false
    }

    logger.mark(`${this.e.logFnc} 下载${name}攻略图`)

    if (!(await common.downFile(url + this.oss, this.sfPath))) {
      return false
    }

    logger.mark(`${this.e.logFnc} 下载${name}攻略成功`)

    return true
  }

  /**
   * 兜底：按角色名分页搜索攻略图
   * 合集接口只返回前20篇且不支持翻页，新角色攻略帖会被挤出，故改用 searchPosts 分页查找
   * 优先取攻略作者(如西风驿站/猫冬)发布的"一图流/图鉴"帖，其次取标题含角色名的帖
   */
  async searchImgByName(name) {
    /** 取某帖中面积最大的图片URL */
    const pickLargest = (val) => {
      let images = val.image_list || []
      if (!images.length) return false
      let max = 0
      images.forEach((v, i) => {
        if (Number(v.size) >= Number(images[max].size)) max = i
      })
      return images[max].url
    }

    /** 分页搜索，返回候选帖(val,isPrefer,isGuide) */
    const doSearch = async (keyword, maxPage) => {
      let lastId = ""
      let isLast = false
      let candidates = []
      for (let page = 0; page < maxPage; page++) {
        let url = `${this.searchUrl}?gids=2&size=20&keyword=${encodeURIComponent(keyword)}`
        if (lastId) url += `&last_id=${lastId}`

        let res = await fetch(url, {
          method: "get",
          headers: {
            Referer: "https://www.miyoushe.com",
            "User-Agent": "Mozilla/5.0",
          },
        })
        if (!res.ok) break
        let data = (await res.json()).data
        if (!data || !data.posts || !data.posts.length) break

        for (let val of data.posts) {
          let subject = val.post.subject || ""
          if (!subject.includes(name)) continue
          let uid = String(val.post.uid || "")
          let isPrefer = this.preferUid.includes(uid)
          let isGuide = /攻略|图鉴|一图流|养成|配装|培养/.test(subject)
          candidates.push({ val, isPrefer, isGuide })
        }

        isLast = !!data.is_last
        lastId = data.last_id
        if (isLast || !lastId) break
      }
      return candidates
    }

    try {
      /** 第一轮：角色名+一图流，优先命中攻略作者(西风驿站/猫冬)的图鉴帖 */
      let pre = await doSearch(`${name}一图流`, 3)
      let prefer = pre.filter((c) => c.isPrefer)
      if (prefer.length) {
        let url = pickLargest(prefer[0].val)
        if (url) {
          logger.mark(`${this.e.logFnc} 搜索兜底命中(优先来源)：${prefer[0].val.post.subject}`)
          return url
        }
      }

      /** 第二轮：纯角色名分页搜索，按 攻略作者 > 攻略类标题 > 图片多 排序 */
      let candidates = await doSearch(name, 8)
      if (!candidates.length) return false
      candidates.sort((a, b) => {
        if (a.isPrefer !== b.isPrefer) return a.isPrefer ? -1 : 1
        if (a.isGuide !== b.isGuide) return a.isGuide ? -1 : 1
        return (b.val.image_list || []).length - (a.val.image_list || []).length
      })
      let url = pickLargest(candidates[0].val)
      if (url) {
        logger.mark(`${this.e.logFnc} 搜索兜底命中：${candidates[0].val.post.subject}`)
      }
      return url
    } catch (error) {
      logger.error(`米游社搜索兜底报错：${error}`)
      return false
    }
  }

  /** 获取数据 */
  async getData(url) {
    let response = await fetch(url, { method: "get" })
    if (!response.ok) {
      return false
    }
    const res = await response.json()
    return res
  }
}
