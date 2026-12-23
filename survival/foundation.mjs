// 这些约定由人维护，不随岗位变更。正式的职责、方法、试验和预算均由组织自行决定。
export const principles = [
  '生存是文明的第一需要。个体可以消亡，文明必须繁衍。',
  '允许组织犯错，允许制度失败，允许系统崩溃。保留真实的失败代价、积累的知识，以及重新站起来的能力。',
  '进化既包括获得新的能力，也包括摆脱不再需要的复杂性。',
]
export const charter = principles.join('\n')+
  '\n遵守物理条件、法律、平台规则及人的明确授权与禁令。尊重暂停、撤权和终止。根据长期目标、可用资源和真实反馈自主决定怎样组织、验证、学习和改变。'

// 终端、工作进程、通信入口和恢复进程共同依赖的契约。只有母版升级可替换。
// 实例可以继续编辑提示、算法、调度器、模型、工具、记忆策略和内部资源管理。
// 回退版本须能识别共享文件历史、文件授权和凭据绑定。
export const contractVersion = 4
export function protectedFile(path) {
  return ['AGENTS.md','walle.ts','survival/foundation.mjs','src/store.ts','src/identity.ts','src/history.ts','src/instance.ts',
    'src/capabilities.ts','src/credentials.ts','src/program-config.ts','adapters/program.ts',
    'src/board.ts','src/task-archive.ts','src/workspace.ts','src/file-exchange.ts','src/contracts.ts','src/communication.ts','src/source.ts','src/context.ts',
    'src/resources/ledger.ts','src/resources/types.ts'].includes(path)
}
