#!/usr/bin/env node

import { spawn } from 'node:child_process'

const args = process.argv.slice(2)

const parseNumberArg = (name, fallback) => {
  const prefix = `${name}=`
  const found = args.find((arg) => arg.startsWith(prefix))
  if (!found) return fallback
  const value = Number(found.slice(prefix.length))
  return Number.isFinite(value) && value > 0 ? value : fallback
}

const splitIndex = args.indexOf('--')
if (splitIndex === -1 || splitIndex === args.length - 1) {
  console.error(
    'Usage: node scripts/run-with-watchdog.mjs [--idle-ms=N] [--stagnation-ms=N] [--max-ms=N] -- <command> [args...]',
  )
  process.exit(2)
}

const commandArgs = args.slice(splitIndex + 1)
const idleMs = parseNumberArg('--idle-ms', 120000)
const stagnationMs = parseNumberArg('--stagnation-ms', 180000)
const maxMs = parseNumberArg('--max-ms', 900000)

// На Windows `npm` — это `npm.cmd`, а `spawn` не умеет резолвить PATHEXT: без shell
// получаем `Error: spawn npm ENOENT` (и `npm run build` / `npm run test:int` не
// запускаются вовсе). Node 18.20+ и не даёт запускать .cmd без shell. Поэтому на
// Windows идём через cmd.exe, на Linux поведение не меняется: там `shell` остаётся
// выключенным, всё как было.
//
// Команда на Windows склеивается в строку: `shell: true` вместе с массивом
// аргументов Node ругается (DEP0190 — аргументы склеиваются без экранирования).
// Аргументы здесь наши, не пользовательские, но лишнее предупреждение в stderr
// каждой сборки — тоже шум, поэтому обходимся строкой.
const isWindows = process.platform === 'win32'

let lastOutputAt = Date.now()
let lastProgressAt = Date.now()
let lastNormalizedLine = ''
const startedAt = Date.now()
let finished = false

const stripAnsi = (value) => value.replace(/\x1b\[[0-9;]*m/g, '')

const normalizeLine = (line) => {
  const withoutAnsi = stripAnsi(line)
  return withoutAnsi
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/[⣷⣯⣟⡿⢿⣻⣽✓]/g, '')
    .trim()
}

const spawnOptions = {
  stdio: ['inherit', 'pipe', 'pipe'],
  env: process.env,
}

const child = isWindows
  ? spawn(commandArgs.join(' '), { ...spawnOptions, shell: true })
  : spawn(commandArgs[0], commandArgs.slice(1), spawnOptions)

const handleChunk = (chunk, write) => {
  const text = chunk.toString()
  write(text)
  lastOutputAt = Date.now()
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    const normalized = normalizeLine(line)
    if (!normalized) continue
    if (normalized !== lastNormalizedLine) {
      lastNormalizedLine = normalized
      lastProgressAt = Date.now()
    }
  }
}

child.stdout.on('data', (chunk) => handleChunk(chunk, (text) => process.stdout.write(text)))
child.stderr.on('data', (chunk) => handleChunk(chunk, (text) => process.stderr.write(text)))

const stop = (reason, code = 124) => {
  if (finished) return
  finished = true
  console.error(`\n[watchdog] ${reason}`)
  if (isWindows) {
    // cmd.exe не пересылает сигнал потомку: убить только его — значит оставить
    // живым «молчаливый» next build, ради которого watchdog и стоит. Гасим дерево.
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    const fallback = setTimeout(() => process.exit(code), 5000)
    killer.on('exit', () => {
      clearTimeout(fallback)
      process.exit(code)
    })
    killer.on('error', () => {
      clearTimeout(fallback)
      process.exit(code)
    })
    return
  }
  child.kill('SIGTERM')
  setTimeout(() => child.kill('SIGKILL'), 5000).unref()
  process.exit(code)
}

const timer = setInterval(() => {
  const now = Date.now()
  if (now - startedAt > maxMs) {
    stop(`max execution time exceeded (${maxMs}ms)`)
    return
  }
  if (now - lastOutputAt > idleMs) {
    stop(`no output for ${idleMs}ms`)
    return
  }
  if (now - lastProgressAt > stagnationMs) {
    stop(`stagnation detected for ${stagnationMs}ms (same output pattern)`)
  }
}, 5000)

child.on('exit', (code, signal) => {
  clearInterval(timer)
  if (finished) return
  finished = true
  if (signal) {
    process.exit(1)
  }
  process.exit(code ?? 1)
})
