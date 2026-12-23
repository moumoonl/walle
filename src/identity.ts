import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const stat=(file:string)=>lstatSync(file,{throwIfNoEntry:false})
export function hasBoard(root:string) {
  return !!(stat(join(root,'.walle-id')) || stat(join(root,'.walle','board.sqlite')))
}
const lost = '组织身份与看板不一致或数据缺失，已停止运行。请核对并恢复该实例的数据，不能以空白看板继续。'

// 标记在数据目录之外。老实例首次正常打开时登记，空目录只在第一次使用时分配身份。
export function boardPath(root:string) {
  const file=join(root,'.walle','board.sqlite')
  const db=stat(file), marker=stat(join(root,'.walle-id'))
  if ((db && !db.isFile()) || (marker && (!marker.isFile() || !db?.size))) throw Error(lost)
  return file
}
export function identify(root:string,db:DatabaseSync) {
  const file=join(root,'.walle-id')
  db.exec('CREATE TABLE IF NOT EXISTS organization(id INTEGER PRIMARY KEY CHECK(id=1), uuid TEXT NOT NULL, started INTEGER NOT NULL)')
  let row=db.prepare('SELECT uuid,started FROM organization WHERE id=1').get()
  if (!row) {
    if (stat(file)) throw Error(lost)
    const old=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board'").get()
    const started=old && db.prepare('SELECT 1 FROM board WHERE id=1').get()?1:0
    row={uuid:randomUUID(),started}
    db.prepare('INSERT INTO organization VALUES(1,?,?)').run(row.uuid,started)
    // 身份登记不因第一条业务指令出错回滚。提交后再生成文件，重启可重建缺失的标记。
    db.exec('COMMIT; BEGIN IMMEDIATE')
  }
  if (!stat(file)) writeFileSync(file,String(row.uuid)+'\n',{mode:0o600,flag:'wx',flush:!process.permission})
  if (readFileSync(file,'utf8').trim()!==row.uuid) throw Error(lost)
  if (row.started && !db.prepare('SELECT 1 FROM board WHERE id=1').get()) throw Error(lost)
}
