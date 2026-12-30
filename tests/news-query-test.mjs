/**
 * 联网搜索的口径（2.6.36 起）：
 * 1) 代码里不再存任何地点/个人数据（`pickCity()` / `CITY_NAMES` / `config.weather` 全删，
 *    连 `lib/weather.js` 这个气象接口客户端也删掉了），搜索词只来自任务原文或调用方给的关键词；
 * 2) 资讯类固定搜「热点资讯 / 时事新闻」，绝不掺地点；
 * 3) 天气类不带任何默认城市，任务原文写哪儿就搜哪儿。
 */
import { ChatEngine } from '../lib/engine.js'

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const store = {
  dir: process.cwd(),
  state: { chats: {} },
  config: { qqnt: {}, talk: {}, sticker: {}, persona: { name: '鱼鱼' }, auto: {} },
  chatState(key) {
    return (this.state.chats[key] ??= { messages: [] })
  },
  saveState() {},
  patchConfig() {},
  saveConfig() {},
  publicConfig() {
    return this.config
  },
  log() {},
}
const engine = new ChatEngine({ store, log: () => {} })

const newsPrompt = '早上播报一下今天的新闻热点，再发一张表情包'
const weatherPrompt = '早上问好，带上示例市今天的天气预报'

check('不再有 pickCity()', typeof engine.pickCity !== 'function')
check(
  '资讯查询就是任务内容本身',
  engine.taskSearchQuery({ prompt: newsPrompt }, { kind: 'news' }).includes('新闻'),
  engine.taskSearchQuery({ prompt: newsPrompt }, { kind: 'news' }),
)
check(
  '地名只来自任务原文：写了就带着，没写就没有',
  engine.taskSearchQuery({ prompt: '播报示例市的新闻热点' }, { kind: 'news' }).includes('示例市') &&
    !/北京|上海|广州|深圳/.test(engine.taskSearchQuery({ prompt: '播报今天的新闻热点' }, { kind: 'news' })),
  engine.taskSearchQuery({ prompt: '播报今天的新闻热点' }, { kind: 'news' }),
)
check(
  '天气查询只跟任务原文走、没有默认城市',
  (() => {
    const query = engine.taskSearchQuery({ prompt: weatherPrompt }, { kind: 'weather' })
    return query.includes('示例市') && !query.includes('北京')
  })(),
  engine.taskSearchQuery({ prompt: weatherPrompt }, { kind: 'weather' }),
)
check(
  '任务没提地点时不会凭空冒出一个城市',
  !/北京|上海|示例市|广州|深圳/.test(engine.taskSearchQuery({ prompt: '提醒大家喝水' }, { kind: 'weather' })),
  engine.taskSearchQuery({ prompt: '提醒大家喝水' }, { kind: 'weather' }),
)
check(
  '普通查询按任务原文',
  /显卡/.test(engine.taskSearchQuery({ prompt: '查一下显卡价格' }, { kind: 'lookup' })),
  engine.taskSearchQuery({ prompt: '查一下显卡价格' }, { kind: 'lookup' }),
)
check(
  '搜索词里不会带「再发个表情包」这类尾巴',
  !/表情/u.test(engine.taskSearchQuery({ prompt: newsPrompt }, { kind: 'news' })),
  engine.taskSearchQuery({ prompt: newsPrompt }, { kind: 'news' }),
)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
