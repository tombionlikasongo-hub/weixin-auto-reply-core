#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { planReplies } from './index.js'

const args = process.argv.slice(2)
const usage = 'Usage: node cli.js <trace.json | ->'
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(usage)
} else if (args.length !== 1) {
  console.error(usage)
  process.exitCode = 2
} else {
  let input
  try {
    input = JSON.parse(readFileSync(args[0] === '-' ? 0 : args[0], 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    console.error('Cannot read input. Supply a readable UTF-8 file containing valid JSON.')
    process.exitCode = 2
  }
  if (!process.exitCode) {
    try {
      console.log(JSON.stringify(planReplies(input), null, 2))
    } catch (error) {
      console.error(error instanceof TypeError ? error.message : 'Replay failed.')
      process.exitCode = 2
    }
  }
}
