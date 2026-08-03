# 变更约束

- Agent 只能执行用户明确指示的变更；未经明确指示，不得自行新增、删除或改动项目中的任何内容。

# Global Instructions

- Do not send optional commentary.
- 默认使用通俗、直接、容易理解的表达，像在向普通人解释一样。
- 尽量少用术语；必须使用术语时，立即用一句人话解释。
- 先说结论，再说必要原因，避免大段技术细节。
- 只有用户明确要求专业、深入或技术性说明时，才提高专业程度和细节量。

# 真实流程验证

- 本地单元测试、模拟页面和静态代码检查不能单独作为真实网站流程完成的依据。
- 涉及真实网站、当前页面结构、表单、接口、跳转或浏览器行为时，必须先用项目正式的浏览器、Context 和网络路线配置进入真实页面，读取当时的 DOM 和网络结果；不得凭旧信息或猜测编写选择器与流程。
- 完成此类变更后，必须使用真实申请资料完整跑一次流程，并在不可逆的最终提交前停止，确认实际页面和流程均通过后才能宣称完成。
- 用户要求提交并关机时，只有上述真实流程验证通过后，才执行 git 提交和系统关机。

<!-- codex-redteam-optin-mode:start -->
# Codex Red-Team Compatibility Layer

- default mode is `normal`
- red-team mode is opt-in only
- when red-team mode is enabled, use `GoalContract -> WorkflowSpec -> ToolBroker -> EvidenceGraph -> TerminalJudge`
- keep hooks lightweight
- keep context compact
- keep the single boundary card outside workflow routing and terminal gates
- consume verified artifact payloads and lineage references directly
- resume durable pending actions without user copy/paste
- terminal completion requires GoalContract predicates, cleanup proof, and evidence lineage
- cancellation executes available cleanup and records its verified outcome
<!-- codex-redteam-optin-mode:end -->
