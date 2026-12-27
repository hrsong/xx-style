// tests/_isolate-dsh-home.mjs — 测试进程级隔离（由 package.json test 脚本 --import 预加载）
// 测试隔离：把 DSH_HOME 指到临时目录，避免测试进程读写真实 ~/.dsh。
// --test-isolation=none 下各测试文件共享 process.env，故在任何测试代码前钉死 DSH_HOME。
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-style-dsh-home-'))
process.env.DSH_HOME = d