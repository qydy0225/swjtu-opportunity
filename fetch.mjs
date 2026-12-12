/**
 * 抓取入口 —— GitHub Actions / 本地命令行调用
 * 读旧 data.json + 注入人工复核源 → 调 core.runPipeline → 写回 data.json
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { runPipeline } from './core.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dataPath = path.join(__dirname, 'data.json')
const seedPath = path.join(__dirname, 'seed', 'study-abroad.json')

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

const previous = await readJson(dataPath, { items: [], meta: {} })
const seedRaw = await readJson(seedPath, [])
const seedAbroad = Array.isArray(seedRaw) ? seedRaw : (seedRaw.items || [])

const { data, log, counts } = await runPipeline({ previous, seedAbroad })
log.forEach((line) => console.log(line))

await writeFile(dataPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
console.log(`[WRITE] data.json 已更新：${data.items.length} 条归档，精选 ${counts.study_abroad + counts.policy + counts.industry_recruitment} 条`)
