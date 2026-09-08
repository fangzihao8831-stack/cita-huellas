# Final destructive-evidence fixes

## Scope

本次只收紧现有 destructive Profile/代理拒绝证据边界，没有增加 selector，也没有启动真实网站流程。

- Shadow Ban 现在只由可信 Sede canonical host/path 上的完整 `Cod. Oper.` 结构化 code + 合法 timestamp 产生；证据带有 `OFFICIAL_STRUCTURED_DOM` provenance。只有 marker、`En breve`、空对象、缺字段或非法 code/time 都不会进入 destructive discard。
- Profile discard 只接受 `httpStatus: 403` 且 provenance 为 `PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE` 的真实主文档响应，并要求现有结构化标题/heading 提取出的稳定 `REQUEST_REJECTED` 模板和安全语义 marker。adapter synthetic 403 使用 `ADAPTER_STATE_CLASSIFICATION`，因此不会触发 delete。
- applicant/help 正文中的 `request rejected`、反射申请资料、support text，以及 generic `BLOCKED`/`TARGET_TIMEOUT` 只保留为非破坏性状态；不会升级为 Profile delete。弱 Shadow Ban 结果仍可观察，但清理路径 fail-closed。

## TDD evidence

先加入并确认 RED，再实现边界并确认 GREEN：

- marker-only `Información Cod. Oper.` / `En breve`：不再产生 shadow-ban evidence；adapter 走 `NO_SLOTS`/cooldown。
- 真实本地 HTTP 403 经 Playwright 主文档 response：记录 `PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE`；裸 synthetic `{ httpStatus: 403 }` 不携带该 provenance。
- canonical rejection heading 才产生稳定模板 marker；申请人/help 正文 marker 不满足模板条件。
- synthetic 403、缺 stable template、无合法结构化 shadow evidence 均不调用 `discardForRejection`；完整合法 code/time/provenance 仍保留原有 destructive path。

## Verification

- `npm run typecheck` — passed。
- `npx vitest run tests/browser/live-appointment-navigation.test.ts --reporter dot` — 96/96 passed。
- `npx vitest run tests/recognition/recognizer.test.ts tests/recognition/normalize.test.ts tests/recognition/capability-extractor.test.ts tests/recognition/handler-registry.test.ts tests/adapters/run-until-adapter.test.ts tests/applicant-attempt.test.ts tests/browser/adspower/adspower-live-context.test.ts --reporter dot` — 146/146 passed。

未执行真实生产导航、最终提交或 git commit。
