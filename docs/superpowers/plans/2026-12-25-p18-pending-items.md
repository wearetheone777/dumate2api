# P18 计划稿：三个条目 + 文档收尾（TDD）

> 批次：P18（2026-12-25）｜工作树 `.worktrees/feat-p18-20251225`｜基线 `50278a6`

## 步骤

1. **探针复现（已完成）**：`_tmp_p18_probe.js` / `_tmp_p18_probe2.js` 拿到 A1–A3、B1–B3
   六格改前证据（见设计稿 §1）。探针脚本用完即删。
2. **条目① TDD**：先写 `test/p18-traework-cooldown.test.js`（软冷却 429 + RA / 硬冷却 503
   不编 RA × 三协议），跑红；改 `src/traework/index.js` 收场分支；跑绿。
3. **条目① 回归口径同步**：`test/p17-direct-real-failures.test.js` 的 `EXPECT.traework`
   从 503 改成 429 + `retryAfter: true`（这是本批**有意**的口径变更，注释写明）。
4. **条目② TDD**：先写 `test/p18-google-stream.test.js`
   （直连全冷却流式 = 非 200 空体 + Google 封套；翻译器零帧 = 502；有帧 = 200 非空；
   搭子流式回归），跑红；改 `src/google.js`（延迟发头 + 零帧 502）与
   `src/server.js`（首帧前失败走 `directErrorResponse`）；跑绿。
5. **条目③ TDD**：`test/p18-upstream-empty-body.test.js`（搭子上游 `{}` → 502
   `upstream_error`；正常 choices 不误伤），跑红；改 `src/server.js`
   `handleGoogleGenerateContent` 非流式成功分支；跑绿。
6. **压测**：三个新测试文件各 `node --test` ×10，要求 10/10。
7. **全量三连**：`node test/run-all.js` ×3；`node test/verify-release-hygiene.js`；
   契约矩阵默认 + `CONTRACT_MATRIX_STRICT=1`。
8. **文档**：`docs/LANDING-2026-12-25-P18.md`、回写 `docs/BACKLOG.md`、
   `docs/TEST-INDEX.md`、`CHANGELOG.md`。
9. **合回**：工作树提交 → `git rebase develop` → 主目录 `git merge --ff-only`；只提交本地。
10. **清理**：删除 `/tmp/p18-*.js`、Windows 侧 `_tmp_p18_*.js`、探针数据目录。

## 风险与边界

- 条目② 改的是**两个入口共用**的翻译器（搭子 9080 也用），所以必须有「有帧时行为不变」
  的回归；`test/unit/sse-tail-line.test.js`、`test/unit/stream-write-safe.test.js`
  是现成的守卫，跑全量即可发现漂移。
- 不在本批：跨通道统一、9080 搭子 OpenAI/Anthropic 空体透传口径、真凭证四类失败自动化。
