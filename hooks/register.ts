/*
## 指令功能概述:
vscode-open-command 的 Windows 版：用 VS Code 開啟目錄，可以帶路徑或只帶目錄名稱；帶名稱時會在「搜尋範圍」內比對目錄名。
在本機執行、不呼叫模型；對話進行中也能立即送出（immediate）。
搜尋範圍以 %USERPROFILE% 往下 4 層為底，可用 include 加入更多目錄（各再往下 4 層），用 exclude 排除目錄名稱或路徑。
加了 include 後，與它同一層、但沒加入 include 的目錄會被自動排除；隱藏目錄（. 開頭）不掃描。

## 指令用法:
- /code: 用 VS Code 開啟當前 session 目錄
- /code <path>: 路徑存在就直接開啟（支援 ~、相對路徑、..、C:\ 與 / 或 \ 分隔）
- /code <name>: 路徑不存在時，在搜尋範圍內比對目錄名稱：唯一匹配直接開、多個匹配跳出選單（最多 4 項）、都沒有就回報不存在
- /code include [path] | -l | -r [編號|路徑]: 管理搜尋範圍
- /code exclude <name|path> | -l | -r [編號|項目]: 管理排除清單；含 \ 或 / 或以 ~ 開頭視為路徑，否則視為名稱

## 與 macOS 版的差異:
- 家目錄取 USERPROFILE；路徑比對不分大小寫，一律以 \ 顯示
- VS Code 由 code.cmd 找出 Code.exe 與 cli.js 直接執行（$.process.run 不經過 shell，無法直接執行 .cmd）
- 沒有 fd 時以 $.fs.list 走訪目錄（Windows 沒有 find）
*/
import type { EngineInterface, Register } from 'claude-code'

const NAME = 'code'
const MAX_DEPTH = 4
const MAX_CHOICES = 4
const SCAN_TIME_LIMIT_MS = 15_000
const DEFAULT_EXCLUDES = [
  'node_modules', // JS 套件
  'vendor', // PHP / Go 套件
  'dist', // 建置輸出
  'build',
  'out',
  'target', // Rust / Java 建置輸出
  'coverage', // 測試覆蓋率報告
  '__pycache__', // Python 快取
  'venv', // Python 虛擬環境（非隱藏名稱）
  'env',
  'AppData', // Windows 使用者程式資料
  'OneDrive', // 雲端同步資料夾：掃描會觸發下載
]

const KEY_INCLUDE = 'include'
const KEY_EXCLUDE = 'exclude'

type Kind = typeof KEY_INCLUDE | typeof KEY_EXCLUDE
type Ctx = { cwd: string; home: string }

// ---- Windows 路徑 ----

const SEP = '\\'
const segments = (p: string) => p.split(/[\\/]+/).filter(Boolean)
const isAbsolute = (p: string) => /^[A-Za-z]:([\\/]|$)/.test(p) || /^[\\/]{2}/.test(p)
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
// a 是否在 b 之下（含 b 本身）
const within = (a: string, b: string) => same(a, b) || a.toLowerCase().startsWith(b.toLowerCase().replace(/\\$/, '') + SEP)
const baseName = (p: string) => segments(p).pop() ?? p
const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2')

// 正規化成 C:\a\b（UNC 為 \\server\share\a）；處理 .、..、~ 與相對路徑
function resolvePath(arg: string, cwd: string, home: string): string {
  let p = arg.trim()
  if (p === '~' || /^~[\\/]/.test(p)) p = home + p.slice(1)
  else if (/^[\\/](?![\\/])/.test(p)) p = cwd.slice(0, 2) + p // \foo：當前磁碟的根目錄
  else if (!isAbsolute(p)) p = `${cwd}${SEP}${p}`

  const unc = /^[\\/]{2}/.test(p)
  const segs = segments(p)
  const rootLen = unc ? 2 : 1 // UNC 的 server\share 不被 .. 往上跳過
  const out: string[] = []
  for (const [i, seg] of segs.entries()) {
    if (i < rootLen) out.push(i === 0 && !unc ? seg.toUpperCase() : seg)
    else if (seg === '.') continue
    else if (seg === '..') { if (out.length > rootLen) out.pop() }
    else out.push(seg)
  }
  if (unc) return SEP + SEP + out.join(SEP)
  return out.length === 1 ? out[0] + SEP : out.join(SEP)
}

const parentOf = (p: string) => {
  const i = p.lastIndexOf(SEP)
  if (i <= 2) return p.slice(0, 3) // C:\
  return p.slice(0, i)
}

const tilde = (p: string, home: string) => (home && within(p, home) ? '~' + p.slice(home.length) : p)
// exclude 項目：含 \ / 或以 ~ 開頭是「路徑」（排除整棵子目錄），否則是「名稱」（任何層級同名都排除）
const isPathRule = (s: string) => /[\\/]/.test(s) || s.startsWith('~')

async function isDir($: EngineInterface, p: string): Promise<boolean> {
  try {
    if (!(await $.fs.exists(p))) return false
    return (await $.fs.stat(p)).kind === 'dir'
  } catch {
    return false
  }
}

// ---- 清單存取（$.store 跨 session 保存）----

async function getList($: EngineInterface, kind: Kind): Promise<string[]> {
  const v = await $.store.get(kind)
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string')
  return kind === KEY_EXCLUDE ? [...DEFAULT_EXCLUDES] : []
}

const setList = ($: EngineInterface, kind: Kind, list: string[]) => $.store.set(kind, list)

// ---- 掃描與比對 ----

async function listDirsWithFd($: EngineInterface, root: string, nameExcludes: string[]): Promise<string[] | null> {
  // --no-ignore：不套用 .gitignore（市場 repo 會用 .gitignore 排除底下子專案）
  const fdArgs = ['--type', 'd', '--max-depth', String(MAX_DEPTH), '--absolute-path', '--color', 'never', '--no-ignore']
  for (const d of nameExcludes) fdArgs.push('--exclude', d)
  for (const bin of ['fd', 'fd.exe']) {
    try {
      const r = await $.process.run([bin, ...fdArgs, '.', root], { timeoutMs: SCAN_TIME_LIMIT_MS })
      if (r.exitCode === 0) return r.stdout.split(/\r?\n/).filter(Boolean).map(p => p.replace(/[\\/]+$/, ''))
    } catch {
      // 沒裝 fd：換下一個
    }
  }
  return null
}

// 沒有 fd 時逐層走訪：略過隱藏目錄、排除名稱與連結（OneDrive 佔位、junction），有時間上限
async function listDirsWithWalk($: EngineInterface, root: string, nameExcludes: string[]): Promise<string[]> {
  const skip = new Set(nameExcludes.map(n => n.toLowerCase()))
  const deadline = Date.now() + SCAN_TIME_LIMIT_MS
  const found: string[] = []
  let level = [root.replace(/\\$/, '')]
  for (let depth = 1; depth <= MAX_DEPTH && level.length && Date.now() < deadline; depth++) {
    const next: string[] = []
    for (const dir of level) {
      if (Date.now() >= deadline) break
      let entries
      try {
        entries = await $.fs.list(dir + SEP)
      } catch {
        continue
      }
      for (const e of entries) {
        if (e.kind !== 'dir' || e.isLink || e.name.startsWith('.') || e.name.startsWith('$') || skip.has(e.name.toLowerCase())) continue
        const full = dir + SEP + e.name
        found.push(full)
        next.push(full)
      }
    }
    level = next
  }
  return found
}

async function listDirs($: EngineInterface, root: string, nameExcludes: string[]): Promise<string[]> {
  return (await listDirsWithFd($, root, nameExcludes)) ?? (await listDirsWithWalk($, root, nameExcludes))
}

// 依匹配程度分層：完全相同 > 開頭相同 > 包含 > 依序出現（模糊），取最優的一層
function matchDirs(query: string, dirs: string[]): string[] {
  const q = query.toLowerCase().replace(/\//g, SEP)
  const hasSep = q.includes(SEP)
  const key = (d: string) => (hasSep ? d.toLowerCase() : baseName(d).toLowerCase())
  const fuzzy = (s: string) => {
    let i = 0
    for (const ch of s) if (ch === q[i]) i++
    return i === q.length
  }
  const tiers: ((k: string) => boolean)[] = hasSep
    ? [k => k.endsWith(SEP + q), k => k.includes(q)]
    : [k => k === q, k => k.startsWith(q), k => k.includes(q), fuzzy]
  for (const t of tiers) {
    const hit = dirs.filter(d => t(key(d)))
    if (hit.length) return hit.sort((a, b) => segments(a).length - segments(b).length || a.localeCompare(b))
  }
  return []
}

// ---- 開啟 VS Code ----

// code.cmd 的位置：PATH 中的 code.cmd，再來是 VS Code 的預設安裝位置
async function findCodeCmd($: EngineInterface, home: string): Promise<string | undefined> {
  const path = (await $.env.get('PATH')) ?? ''
  const localAppData = (await $.env.get('LOCALAPPDATA')) ?? `${home}\\AppData\\Local`
  const programFiles = (await $.env.get('ProgramFiles')) ?? 'C:\\Program Files'
  const candidates = [
    ...path.split(';').filter(Boolean).map(d => d.replace(/[\\/]+$/, '') + '\\code.cmd'),
    `${localAppData}\\Programs\\Microsoft VS Code\\bin\\code.cmd`,
    `${programFiles}\\Microsoft VS Code\\bin\\code.cmd`,
  ]
  for (const c of candidates) {
    try {
      if (await $.fs.exists(c)) return c
    } catch {
      // 讀不到：換下一個
    }
  }
  return undefined
}

// code.cmd 的內容是 `"%~dp0..\Code.exe" "%~dp0..\<…>\cli.js" %*`（ELECTRON_RUN_AS_NODE=1）：
// 取出這兩個路徑直接執行，就不必經過 cmd.exe 處理引號與特殊字元
async function codeCommand($: EngineInterface, codeCmd: string): Promise<string[] | undefined> {
  try {
    const text = await $.fs.read(codeCmd)
    const binDir = codeCmd.slice(0, codeCmd.lastIndexOf(SEP) + 1)
    const quoted = [...text.matchAll(/"([^"]+)"/g)].map(m => (m[1] ?? '').replace(/%~dp0/gi, binDir))
    const exe = quoted.find(q => /\.exe$/i.test(q))
    const cli = quoted.find(q => /cli\.js$/i.test(q))
    if (!exe || !cli) return undefined
    const [exeAbs, cliAbs] = [resolvePath(exe, binDir, ''), resolvePath(cli, binDir, '')]
    if (!(await $.fs.exists(exeAbs)) || !(await $.fs.exists(cliAbs))) return undefined
    return [exeAbs, cliAbs]
  } catch {
    return undefined
  }
}

async function openInCode($: EngineInterface, dir: string, home: string): Promise<string> {
  const codeCmd = await findCodeCmd($, home)
  if (!codeCmd) return "找不到 VS Code 的 code 指令：請安裝 VS Code，或在 VS Code 執行「Shell Command: Install 'code' command in PATH」"
  const direct = await codeCommand($, codeCmd)
  const attempts: { argv: string[]; env?: Record<string, string> }[] = []
  if (direct) attempts.push({ argv: [...direct, dir], env: { ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' } })
  // 備援：交給 cmd.exe 執行 code.cmd（路徑含 & 等字元時可能失敗）
  attempts.push({ argv: ['cmd.exe', '/d', '/c', codeCmd, dir] })
  let lastError = ''
  for (const { argv, env } of attempts) {
    try {
      const { exitCode, stderr } = await $.process.run(argv, { env, timeoutMs: 15_000 })
      if (exitCode === 0) return `已用 VS Code 開啟 ${tilde(dir, home)}`
      lastError = `exit ${exitCode}：${stderr.trim() || dir}`
    } catch (err) {
      lastError = String(err)
    }
  }
  return `code 指令執行失敗（${lastError}）`
}

// ---- 選單 ----

// 從 items 選要移除的項目：≤4 個用多選；更多就分頁單選（每頁 3 個 +「下一頁」）
async function pickToRemove($: EngineInterface, title: string, items: string[]): Promise<string[]> {
  if (items.length <= MAX_CHOICES) {
    const ans = await $.ui.ask(`${title}：要移除哪些？（可多選）`, { header: '移除', options: items, multiSelect: true })
    return items.filter(i => ans.split(',').map(s => s.trim()).includes(i))
  }
  const NEXT = '下一頁 →'
  const per = MAX_CHOICES - 1
  for (let page = 0; ; page = (page + 1) % Math.ceil(items.length / per)) {
    const slice = items.slice(page * per, page * per + per)
    const pages = Math.ceil(items.length / per)
    const ans = await $.ui.ask(`${title}：要移除哪一個？（第 ${page + 1}/${pages} 頁）`, { header: '移除', options: [...slice, NEXT] })
    if (ans === NEXT) continue
    if (items.includes(ans)) return [ans]
    return []
  }
}

// ---- include / exclude 子指令 ----

const LABEL: Record<Kind, string> = { include: '搜尋範圍', exclude: '排除清單' }

async function manage($: EngineInterface, ctx: Ctx, kind: Kind, rest: string): Promise<string> {
  const { cwd, home } = ctx
  const list = await getList($, kind)
  const label = LABEL[kind]
  const [flag, ...more] = rest.split(/\s+/).filter(Boolean)
  const target = unquote(more.join(' '))

  if (flag === '-l') {
    if (!list.length) return kind === KEY_INCLUDE ? `${label}未設定，使用預設：~（整個 %USERPROFILE%）` : `${label}是空的`
    const lines = list.map((x, i) => `  ${i + 1}. ${x}${kind === KEY_EXCLUDE ? (isPathRule(x) ? '（路徑）' : '（名稱）') : ''}`)
    return `${label}（${list.length}）：\n${lines.join('\n')}`
  }

  if (flag === '-r') {
    if (!list.length) return `${label}是空的，沒有可移除的項目`
    let removed: string[]
    if (target) {
      const n = Number(target)
      const norm = kind === KEY_INCLUDE || isPathRule(target) ? tilde(resolvePath(target, cwd, home), home) : target
      const hit = Number.isInteger(n) && n >= 1 && n <= list.length
        ? list[n - 1]
        : list.find(x => same(x, target) || same(x, norm))
      if (!hit) return `${label}中沒有：${target}（用 /code ${kind} -l 查看）`
      removed = [hit]
    } else {
      try {
        removed = await pickToRemove($, label, list)
      } catch {
        return '已取消'
      }
    }
    if (!removed.length) return '未移除任何項目'
    await setList($, kind, list.filter(x => !removed.includes(x)))
    return `已從${label}移除：${removed.join('、')}`
  }

  if (flag?.startsWith('-')) return `不認得的選項：${flag}（可用 -l 列出、-r 移除）`

  const raw = unquote(rest)
  let item: string
  if (kind === KEY_INCLUDE) {
    const abs = resolvePath(raw || '.', cwd, home)
    if (!(await isDir($, abs))) return `目錄不存在：${raw}`
    item = tilde(abs, home)
  } else {
    if (!raw) return '請指定要排除的目錄名稱或路徑，例如 /code exclude node_modules 或 /code exclude ~\\projects\\old'
    if (isPathRule(raw)) {
      const abs = resolvePath(raw, cwd, home)
      if (!(await isDir($, abs))) return `目錄不存在：${raw}`
      item = tilde(abs, home)
    } else item = raw
  }
  if (list.some(x => same(x, item))) return `${label}已經有：${item}`
  await setList($, kind, [...list, item])
  return `已加入${label}：${item}`
}

// ---- 開啟 ----

async function openByArg($: EngineInterface, ctx: Ctx, arg: string): Promise<string> {
  const { cwd, home } = ctx

  // 1. 路徑本身存在
  const direct = resolvePath(arg, cwd, home)
  if (await isDir($, direct)) return openInCode($, direct, home)

  // 2. 在搜尋範圍內比對目錄名稱
  const includes = await getList($, KEY_INCLUDE)
  const excludes = await getList($, KEY_EXCLUDE)
  const incAbs = includes.map(r => resolvePath(r, cwd, home))
  const roots = [home || cwd.slice(0, 3), ...incAbs]
  const nameEx = excludes.filter(x => !isPathRule(x))
  const pathEx = excludes.filter(isPathRule).map(x => resolvePath(x, cwd, home))

  // include 的同層排除：父目錄是某個 include 的父目錄、自己卻不是 include（也不是 include 的上層）就排除
  const incParents = incAbs.map(parentOf)
  const keep = (a: string) => incAbs.some(i => within(i, a))
  const siblingExcluded = (d: string) => {
    for (let a = d; segments(a).length > 1; a = parentOf(a)) {
      if (incParents.some(p => same(p, parentOf(a))) && !keep(a)) return true
    }
    return false
  }
  const excluded = (d: string) => pathEx.some(p => within(d, p)) || siblingExcluded(d)

  const all = new Map<string, string>() // 小寫 → 原路徑，去除大小寫不同的重複
  for (const root of roots) {
    if (excluded(root) || !(await isDir($, root))) continue
    for (const d of await listDirs($, root, nameEx)) if (!excluded(d)) all.set(d.toLowerCase(), d)
  }
  const hits = matchDirs(arg, [...all.values()])
  const scope = roots.map(r => tilde(r, home)).join('、')

  if (hits.length === 0) return `目錄不存在：${arg}（已搜尋 ${scope}，深度 ${MAX_DEPTH}）`
  const [only] = hits
  if (hits.length === 1 && only) return openInCode($, only, home)

  const labels = hits.map(h => tilde(h, home))
  if (hits.length > MAX_CHOICES) {
    const list = labels.slice(0, 20).map((l, i) => `  ${i + 1}. ${l}`).join('\n')
    const more = hits.length > 20 ? `\n  …另有 ${hits.length - 20} 個` : ''
    return `「${arg}」有 ${hits.length} 個匹配，請輸入更精確的名稱或路徑：\n${list}${more}`
  }

  let picked: string
  try {
    picked = await $.ui.ask(`「${arg}」有 ${hits.length} 個匹配，要開啟哪一個？`, { header: '開啟目錄', options: labels })
  } catch {
    return '已取消'
  }
  const idx = labels.indexOf(picked)
  const chosen = hits[idx]
  if (chosen) return openInCode($, chosen, home)
  // 在「Other」輸入的文字：當作路徑再試一次
  const typed = resolvePath(picked.trim(), cwd, home)
  if (await isDir($, typed)) return openInCode($, typed, home)
  return `目錄不存在：${picked.trim()}`
}

// ---- 參數補全 ----

const SUBS = [
  { text: 'include', description: '加入搜尋範圍（不帶路徑 = 當前目錄）' },
  { text: 'exclude', description: '加入排除清單（目錄名稱或路徑）' },
]
const FLAGS = [
  { text: '-l', description: '列出清單' },
  { text: '-r', description: '選擇要移除的項目' },
]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: NAME,
      description: '用 VS Code 開啟目錄；可帶路徑或目錄名稱（本機執行，不呼叫模型）',
      argumentHint: '[path|name] | include|exclude [path] [-l|-r]',
      immediate: true,
    })
    return next(e)
  })

  on('prompt.autocomplete', async ($, e, next) => {
    const before = e.text.slice(0, e.cursor)
    const base = await next(e)
    let rows: typeof SUBS = []
    if (/^\/code\s+\S+$/.test(before)) rows = SUBS
    else if (/^\/code\s+(include|exclude)\s+\S+$/.test(before)) rows = FLAGS
    const mine = rows.filter(r => r.text.startsWith(e.token) && r.text !== e.token)
    return mine.length ? { suggestions: [...base.suggestions, ...mine] } : base
  })

  on('command.run', { command: NAME }, async ($, e) => {
    const { platform } = await $.session.info()
    if (platform !== 'windows') return { text: `這是 /code 的 Windows 版，目前系統是 ${platform ?? 'unknown'}；請改裝 vscode-open-command` }

    const cwd = await $.session.cwd()
    const ctx: Ctx = { cwd: resolvePath(cwd, cwd, ''), home: (await $.env.get('USERPROFILE')) ?? '' }
    if (ctx.home) ctx.home = resolvePath(ctx.home, ctx.home, '')
    const args = e.args.trim()

    const sub = args.match(/^(include|exclude)(?:\s+(.*))?$/)
    if (sub) return { text: await manage($, ctx, sub[1] as Kind, sub[2] ?? '') }

    const arg = unquote(args)
    if (!arg) return { text: await openInCode($, ctx.cwd, ctx.home) }
    return { text: await openByArg($, ctx, arg) }
  })
}
