#!/usr/bin/env node
/**
 * 版本一致性检查（F13 的验收工具）。
 *
 * 为什么要有它：package.json 的 version、宿主半 `lib/index.js` 的 BUILD、
 * 浏览器半 `lib/client.js` 的 CLIENT_BUILD、README / STATUS 里的版本号是几个
 * 各自独立的地方，手改很容易漏一处；漏了 `/health` 报的 build 就和 package.json
 * 对不上，重启后也判断不了跑的是哪一版。这里机械对齐，发布前跑一次即可。
 *
 * 用法：node scripts/version-check.mjs   （npm run verify:version）
 * 退出码：0 全一致；1 有不一致（逐条列出）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')

const pkg = JSON.parse(read('package.json'))
const version = pkg.version
const expectedBuild = 'v' + version + '-dafeiyu-standalone'

const failures = []
const check = (label, ok, detail) => {
  if (!ok) failures.push(label + '：' + detail)
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' → ' + detail))
}

check('package.json version', /^\d+\.\d+\.\d+/.test(version), JSON.stringify(version))

const releases = Object.keys(pkg?.dsh?.compatibility?.dshReleases ?? {})
check(
  'compatibility.dshReleases 含 0.2.2-rc.5',
  releases.includes('0.2.2-rc.5'),
  '现有 ' + JSON.stringify(releases),
)

const indexJs = read('lib/index.js')
check(
  'lib/index.js 的 BUILD 由 package.json 派生',
  indexJs.includes("const BUILD = 'v' + PKG.version + '-dafeiyu-standalone'"),
  '没有找到派生写法（手写的 BUILD 会漂移）',
)

const clientJs = read('lib/client.js')
const clientBuild = /const CLIENT_BUILD = '([^']+)'/.exec(clientJs)?.[1]
check('lib/client.js 的 CLIENT_BUILD', clientBuild === expectedBuild, '实际 ' + JSON.stringify(clientBuild) + '，应为 ' + JSON.stringify(expectedBuild))

const readme = read('README.md')
check('README 当前版本与 BUILD', readme.includes('`' + version + '`') && readme.includes('`BUILD = ' + expectedBuild + '`'), 'README 里的版本号 / BUILD 与 package.json 不一致')

const status = read('STATUS.md')
check('STATUS 当前版本与 BUILD', status.includes('`' + version + '`') && status.includes('`' + expectedBuild + '`'), 'STATUS 里的版本号 / BUILD 与 package.json 不一致')

if (failures.length > 0) {
  console.error('\n版本不一致 ' + failures.length + ' 处：')
  for (const f of failures) console.error(' - ' + f)
  process.exit(1)
}
console.log('\n版本一致：' + version + ' / ' + expectedBuild)
