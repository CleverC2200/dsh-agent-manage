# R05 本地取证

在 DSH 工作区准备固定的 UTF-8 输入 JSON。保留本轮快照、筛选范围和规则版本，`groups` 是四方并行时从本次全体库存生成的 `基地|YYYYMM` 到字符串物料编码数组的映射。保留业务键到来源库存 ID 的对应关系。续跑使用同一输入和回执目录。

从 DSH 本机终端运行随包 `scripts/r05_query.py`。以下命令中的脚本路径按实际加载的 Skill 目录解析。固定脚本负责分批、结果对账、计算正剩余计划和持久化回执。

```text
python r05_query.py r05_remaining.json r05_receipts next
python r05_query.py r05_remaining.json r05_receipts commit <批号> <明细响应.json> <计数响应.json>
python r05_query.py r05_remaining.json r05_receipts export r05_evidence.json
```

`next` 输出首个缺批及 `requests.detail` 和 `requests.total` 两个原样请求。用已注册的 BKN `bkn_start_interaction` 取得会话上下文，在每个请求中补入 `bkn_context`，分别直接调用 BKN 的 `run_cypher`。每次 MCP 调用只执行一条查询。使用 DSH 可读的结构化结果或工具输出文件；保存对应批号的内层 JSON（含 `entries`）供 `commit` 读取。内联 JSON 或 TOON 表由客户端直接送入回执程序；工具截断、无法取得完整 JSON 或批号对应不清时不提交回执。

重复 `next` 和 `commit`。某批持续失败时可用 `next --after <批号>` 继续后面的批次，`export` 会显式列出缺批。用已核对的省区证据关联来源库存 ID，按业务规则形成候选；无回执的库存标为未取证。日志记录查询和本地处理耗时。

四 Agent 模式用 sales.py plan 生成输入。各组按基地、生产月和物料分别对账，共享余额由总控确认责任后统一分配。
