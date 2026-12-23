# 页面写入合同

1. 每轮导入先调用 `gea_plugin_page_apply`，参数为 `{"directory":true,"values":true}`。在 `directory.entries` 中读取 `report:import-scope` 的授权基地，确认 `report:import-preview` 支持 `preview`。`gea_page` 返回的 `actions` 是另一份列表，即使为空也要读上述目录。若本轮工具缺失、目录读取失败或缺少预览动作，分别说明实际阻断点，请用户在当前会话打开订单工作台，待加载完成后继续。不要要求用户声明动作或另找导入入口。
2. 用 `gea_page` 的 `{"action":"context","focus":"importPreview"}` 读取当前周期和范围。原样使用 importPreview.period，end 为不含的结束日，不把本周和月累计混用。importPreview.scope.bases 可能被裁剪为样本，不能当完整授权列表。使用用户明确指定的基地，服务端按完整授权集合校验。拒权时停止，不改写成别的基地。濮阳不进入基地卡片。
3. 校验来源、周期和目标区域后，再次调用 `gea_plugin_page_apply`，传 `kind=invoke`、`target=report:import-preview`、`action=preview`，`value` 为下述 JSON 序列化后的字符串。此调用只启动预览，不保存业务内容。
4. 预览动作先打开“工作台内容填充预览”弹窗并启动后台校验；动作回执 applied=true 只表示已启动，不表示校验完成或已保存。importPreview.processing=true 时只读回查状态，保持原批次，不重复下发；processing=false 后以 previewId、canCommit、counts、status、awaitingUserConfirmation 判断预览是否成功。校验失败必须报告具体 status，不把已启动当成成功。confirmationMode=dialog-only；canCommit 只表示内容校验通过，不表示 Agent 有提交权限。
5. Agent 到此停止，提示用户在弹窗点击“确认导入”或“取消”。即使用户在聊天中授权或回复确认，也不得调用提交动作或代点确认按钮；目录不提供 report:import-commit 是预期行为，不代表保存功能缺失。用户点击确认后，页面核对周期和版本并实际保存；取消、关闭或 Escape 会清除待导入预览，不写入。
6. 用户操作后可只读查询 importPreview.status 核验结果：数据库成功回执才可说已保存；等待确认、预览和 pending 均不算保存。失败或超时不宣称成功，保持逻辑批次重试并重新由用户在弹窗确认。

## JSON 结构

所有未知字段均被拒绝，不传 SQL、指标值、权限或 HTML。schemaVersion=1；batchId 是 8–80 位字母数字、下划线、连字符，代表同一来源同一周期的逻辑批次，更新时保持不变。相同内容重复提交不新增；同批新内容保留历史、只展示最新版本。每批最多 50 条明细、60KB；超限明确拆批，不能丢弃。

- period: {type,start,end}，原样取当前页面上下文。
- source: {kind,name,sha256?}。真实文件 kind=file，必须提供真实文件 SHA256；明确用户文本 kind=message；示例 kind=example 不允许提交。
- summary: {positive?,risk?,rhythm?}。值为有依据的文本；不提供的字段省略。人工维护的摘要保留；有人工内容时，导入摘要在同一区域的“补充结论”中显示，核验时同时读取 supplementalSummary，不把保留人工内容误判为未保存。
- unmet: [{key,base,source:{sheet,row},dimension,entity,reason,measure}]。dimension 仅 base/item/director，base 维度 entity 必须等于 base。每条须有实际工作表与从 1 开始行号；明确文本可用 sheet=当前对话、row=段落序号。

品项汇总例外：dimension=item 且内容属于当前报告完整授权范围的跨基地品项汇总时，明确传 base=""，表示当前报告授权范围，不能省略 base，也不能任选一个基地挂靠、拆成重复的基地卡片或填“全国”。服务端将预览和保存绑定到当前身份的报告范围，不因此取得其他基地权限。明确某一基地的品项内容仍填该授权基地。基地、应责总监未达成项继续要求具体授权基地。

- short: [{key,base,source:{sheet,row},direction,measure,issue}]。
- long: [{key,base,source:{sheet,row},mechanism,content,goal,status}]。

短期追进、长期机制属于当前报告授权范围的汇总措施时，也明确传 base=""；不为汇总措施虚构单个基地。明确某基地的措施仍须填该授权基地。主导责任部门保留在 short.measure、long.content 中，不添加未知字段或把部门误当执行状态；未提供执行状态时 long.status 写“待核验”。

提交预览前逐字段核对：没有内容的可选摘要字段应省略，不发送空字符串；每条明细的所有列出字段均须为非空文本。长期机制状态未提供时写“待核验”，不虚构已执行状态。source.name 最多 200 字，key 最多 80 字，base 最多 50 字，source.sheet 最多 100 字，均不得放入链接或 HTML。

如预览返回 ORDER_IMPORT_TEXT_INVALID，读取 status 中的字段路径及具体原因（空值、非文本、超长、HTML/链接），修正该字段后保持同一 batchId 和每条 key 重新预览。超长内容须按完整事项拆分，不能截断丢弃业务事实；仅缺内容时使用上文规定的待核验或待制定占位。不要用更换基地、周期或新批次绕过校验。processing=true 时继续等待，不重复调用；修正后回读 previewId、canCommit 和 counts，成功后仍等待用户在弹窗确认。

每类数组内 key 稳定且唯一，更新同一行时复用。空数组可以省略。普通文本最多 1600 字，实体和状态最多 120 字。文本不含 HTML 或链接。缺少原因写待核验；缺措施写待制定改善措施，不能伪造已执行状态。溯源只保存在后台；卡片只展示原因和措施。人工修改、删除导入项后按人工结果保留，重复导入不恢复已删内容。
