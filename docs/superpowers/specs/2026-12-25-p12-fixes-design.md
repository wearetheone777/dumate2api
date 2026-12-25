# P12 批设计稿：P10 契约矩阵不一致修复 + 3 个鲁棒性条目（2026-12-25）

## 背景与范围

P10 契约矩阵（`test/contract-matrix.test.js`，136 格）当时只测不修，抓到两类真实不一致。本批修复这两类，并新增 3 个离线可确定性复现的真实缺陷。全程离线、不打真实上游；只提交本地，不 push/发版/打 tag/改版本号。

工作树：`.worktrees/feat-p12-20251225`（分支 `feat/p12-20251225`，基于 develop HEAD `342a817`）。

## P10-1：9080 对仅配 region 的 key 误返 503（3 格）

**现象**：9080 端口对仅配置 `region=intl`（无 channel、无 model_allowlist）的 key，OpenAI/Anthropic/Google 三协议均误返 `503 channel dumate unavailable`；9084 对同一情形正确返 `403 region_not_available`。

**根因**（已探针复现，strict 模式三格均 `503 !== 403`）：
- `src/server.js` 模型预读门控（约 3652-3669 行）只在 key 配了 `model_allowlist`（`hasModelRule`）或 `channel`（`hasChannelRule`）时才预读请求体取 `model`。仅配 `region` 的 key 两类规则都没有 → `model` 保持 `null` → `reqChannel` 推导分支（`else if (model)`）不进入 → `reqChannel = ''`。
- `src/keys.js` 区域规则（约 313-317 行）要求 `channel` 非空才判：`if (!targets && key.region && channel) { if (key.region === 'intl' && CN_ONLY_CHANNELS.has(channel)) return region_not_available }`。`channel` 为空串时整段跳过，validate 放行。
- 放行后进入 handler，`router.resolve` 把 `model-text` 归到 `dumate` 通道（已探针确认 `dumate ∈ CN_ONLY_CHANNELS`、`resolve('model-text').channel === 'dumate'`），离线无可用账号 → 503 `channel dumate unavailable`。
- 9084（`src/web-gateway.js` 约 692 行）对模型 POST 恒设 `reqChannel = isModelPost ? 'dumate' : ''`，所以区域规则命中，正确返 403。

**修法**：在 `src/server.js` 预读门控增加 `hasRegionRule = key && !!key.region`，使仅配 region 的 key 也预读 `model`，从而推导出 `reqChannel`，让区域规则在鉴权段命中，与 9084 同口径返 `403 region_not_available`。不动 `keys.js` 区域规则（其「channel 未知即跳过」的口径对只读/清单路径是正确语义，问题在 9080 没把 channel 推导出来）。

**契约矩阵断言**：从 `src/contract-matrix.js` 的 `KNOWN_DIVERGENCE_TODO` 移除 P10-1 的 3 格，使 `region-only-403` 场景在默认模式下严格断言（非 todo）。

**验收**：默认模式全绿；`CONTRACT_MATRIX_STRICT=1` 时这 3 格不再失败。

## P10-2：9084 缺重复 /v1 前缀的 404 code/hint（1 格）

**现象**：9084 对 `GET /v1/v1/models` 返 404 但无 `code: 'duplicated_v1_prefix'` 与 `hint`；9080（`src/server.js` 约 3904-3925 行）有完整实现。

**根因**：`src/web-gateway.js` 的 404 收尾（约 747-749 行）直接走 `not_found`，没有 9080 的 `dupV1` 正则分支。

**修法**：在 `src/web-gateway.js` 404 收尾前补与 9080 同判据、同文案的 `dupV1` 分支，返回 `code: 'duplicated_v1_prefix'` + `hint: { received, expected }` + 相同 message（OpenAI 形状，`error.type: 'invalid_request_error'`）。

**契约矩阵断言**：从 `KNOWN_DIVERGENCE_TODO` 移除 P10-2 的 1 格。

**验收**：默认模式全绿；strict 模式该格不再失败；两入口对 `/v1/v1/...` 返回同样的 code 与 hint 文案。

## P12-A：dumate-billing 速率缓存无锁 RMW 跨进程丢更新

**现象**：`src/dumate-billing.js` `saveRateEntry`（约 156-205 行）做「读盘 → 改 → 写 tmp → `fs.renameSync` 替换」的读-改-写，**未加 `filelock`**，且用固定 tmp 名 `dumate-rate-cache.json.tmp`。9080/9084 两个网关进程都可能写同一速率缓存：A 读盘后、写盘前，B 也读盘并写盘，A 的写覆盖 B（或反之），跨进程丢更新——正是 P8-B 在 key-quota 已修、此处遗漏的同一类缺陷。

**根因**：无锁 RMW + 固定 tmp 名 + `fs.renameSync`（无 EPERM 重试）。

**修法**：`saveRateEntry` 的读-改-写整体包进 `filelock.withLock(rateCachePath(), ...)`，写 tmp 用 `${FILE}.${pid}.tmp` 唯一名，替换用 `filelock.renameAtomic`；写前清理非本进程陈旧 tmp（复用 key-quota 的清理口径）。

**测试**：`test/unit/dumate-rate-cache-lock.test.js`——两进程并发 `saveRateEntry` 不同模型，落盘后两个条目都在（旧实现丢一个）；重复写同一模型幂等；陈旧 tmp 被清理。

## P12-B：expiring 快照 update 用 renameSync 无 EPERM 重试

**现象**：`src/expiring.js` `update`（约 150-175 行）声明「读写都走 tmp+rename 原子替换（与 store.js 同纪律）」，但实际用 `fs.renameSync` 而非 `filelock.renameAtomic`。Windows 上杀软短暂持有句柄会让 `renameSync` 随机抛 EPERM，`update` 的 `catch` 吞掉返回 false，快照写盘失败且不重试，FEFO 静默退回普通轮询。

**根因**：用了裸 `renameSync`，缺 `renameAtomic` 的 EPERM/EBUSY/EACCES 退避重试。

**修法**：`update` 的 tmp→target 替换改用 `filelock.renameAtomic`。

**测试**：`test/unit/expiring-atomic-write.test.js`——stub `fs.renameSync` 首次抛 EPERM，验证 `update` 经 `renameAtomic` 重试后成功写盘（旧实现直接失败返回 false）。

## P12-C：agent-setup backupConfig 备份文件非原子直接写

**现象**：`src/agent-setup.js` `backupConfig`（约 134 行）用 `fs.writeFileSync(file, readF(configPath), 'utf8')` 直接写备份文件，未走项目铁律的「tmp + 原子 rename」。备份文件是 `restore` 的回退对象（`latestBackup`/`restore` 读它还原配置）；写一半崩溃会留下损坏的半截备份，restore 读到坏数据。同文件 `writeIndex`（约 107-110 行）已用 tmp+rename，`backupConfig` 却没遵守，口径不一致。

**根因**：备份文件直接 `writeFileSync`，非原子。

**修法**：`backupConfig` 的备份文件写入改为「写 `${file}.tmp` → `filelock.renameAtomic` 替换」，与 `writeIndex`/项目铁律同口径。

**测试**：`test/unit/agent-setup-backup-atomic.test.js`——注入写盘在中途抛错，验证不留半截损坏备份、原文件不受影响；正常路径备份内容正确且经原子替换。

## 测试与验收总纲

- 新增测试放 `test/`（命名与既有约定一致：`test/unit/*.test.js`）；不改 `test/contract-matrix.test.js` 之外既有测试的期望值。
- 跑 `node test/run-all.js` 与 `node test/verify-release-hygiene.js` 全绿。
- 契约矩阵：默认模式全绿、`CONTRACT_MATRIX_STRICT=1` 复现通过（修复后不再失败）。
- 合回本地 develop（fast-forward），不 push。
