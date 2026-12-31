import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'

const run = promisify(execFile)
const mac = process.platform === 'darwin'
const program = mac ? '/usr/bin/osascript' : '/usr/bin/notify-send'
export const canNotify = (mac || process.platform === 'linux') && existsSync(program)

export async function notifyVideo(status, task) {
  if (!canNotify) return
  const state = status === 'succeeded' ? '生成完成' : status === 'failed' ? '生成失败'
    : status === 'expired' ? '已过期' : '已取消'
  const suffix = /^[\w-]+$/.test(task) ? '（尾号 ' + task.slice(-6) + '）' : ''
  const title = 'Magpie Coze'
  const message = '视频' + suffix + state + '。可用原任务号查询结果。'
  const args = mac
    ? ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Magpie Coze"',
        '-e', 'end run', message]
    : [title, message]
  await run(program, args, { timeout: 4000 })
}
