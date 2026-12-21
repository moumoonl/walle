import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { runLearningDemo } from '../demo-learning.ts'

test('指挥官按回执试行并采纳，自选时间复核后撤销，伙伴从新会话读到更正', async () => {
  const { board, views, first, early, second, idle, environment, experiments, history } = await runLearningDemo()
  assert.deepEqual([first, early, second, idle], [4, 0, 5, 0])
  assert.deepEqual(board.alarms, [])
  assert.equal(board.activity?.at(-1)?.role, 'partner')
  assert.ok(Object.values(board.seats).every(s => !s.session))
  assert.deepEqual(board.cards.map(c => [c.stage, c.title.length, c.receipts?.[0].output]), [
    ['done', 3, '3'], ['done', 3, '2'],
  ])
  const ids = board.cards.map(c => c.receipts![0].id)
  assert.equal(new Set(ids).size, 2)
  for (const id of ids) assert.ok(experiments.includes(id))
  assert.match(experiments, /X1/)
  assert.match(experiments, /X2/)
  assert.match(experiments, /K1/)
  assert.match(environment, /短文本的 UTF-16 长度与码点数相同/)
  assert.match(environment, /含表情符号的短文本可能出现长度偏差/)
  assert.deepEqual(history.match(/R1｜[^｜]+/g), ['R1｜提议', 'R1｜试行', 'R1｜采纳', 'R1｜废止'])

  const trial = views[1]
  assert.deepEqual(trial.rules, [])
  assert.deepEqual(trial.learning.lessons, [])
  const adopted = views[first]
  assert.deepEqual(adopted.learning.lessons.map(k => k.id), ['K1'])
  assert.match(adopted.rules[0], /^R1 /)
  assert.deepEqual(adopted.learning.experiments, [])
  const after = views.at(-1)!
  assert.deepEqual(after.learning.lessons, [])
  assert.deepEqual(after.rules, [])
  assert.deepEqual(after.learning.experiments, [])
  assert.deepEqual(after.learning.environment.map(e => e.id), ['E1'])
  assert.match(JSON.stringify(after.learning.environment), /含表情符号的短文本可能出现长度偏差/)
  assert.doesNotMatch(JSON.stringify(after), /短文本的 UTF-16 长度与码点数相同|暂用 JS 字符串长度/)
})
