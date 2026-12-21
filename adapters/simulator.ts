import type { SimulationAdapter } from '../src/resources/types.ts'

// 纯离线样本。测量 Unicode 码点数量，不读写文件或网络。
export const simulator: SimulationAdapter = {
  descriptor: { id: 'simulator', name: '模拟文字测量', kind: 'tool', capabilities: ['measure'] },
  status: () => 'ready',
  estimate: () => 1,
  execute({ capability, text }) {
    if (capability !== 'measure') throw Error('未知模拟能力。')
    return { value: String(Array.from(text).length) }
  },
}
