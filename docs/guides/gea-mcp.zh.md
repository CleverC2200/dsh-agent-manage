# GEA 网关 MCP

GEA Host 保留登录、凭据和业务授权。Manage 从网关授权清单动态注册工具说明和输入 Schema。公开名称以 `mcp__gea-gateway__` 开头，调用时使用服务端原名。每个会话只能看到和调用自己获准的工具。`geaMcp: false` 可关闭集成；不再通过 Manage 配置或模型参数选择 Consumer。

每次调用由 GEA 根据真实 Core Session 的已安装启用业务预设确定 Consumer。销售、库存等业务模式分别使用自己的身份，普通编程预设或无 Agent 的调用不可借用默认身份。切换业务预设、环境或账号后，旧调用不能向新上下文返回结果。

查询 Cube 时，模型先用 `inspect_cube_model` 按业务关键词或实际模型查看说明，读取 View 的当前 `aliasMember`，再按原 Schema 调用 `query_business_data`。一次调用只查询一个底层模型；`action=query`、`response_mode=inline_complete`。Host 用原业务和传输会话读取结果制品，核原文摘要、具名数据集、行数及分页；不会改用旧 Cube、任意 SQL 或存储地址。

服务端授权与模型成员发布均以真实回执为准。`DATA_QUERY_MEMBER_NOT_PUBLISHED` 保留原码和本次失败，独立合法查询仍可执行；不能把它当作参数格式错误自动修改重试。工具可发现、说明可见和真实业务查询成功分别验收。

退出、切账号及切环境时先取消旧调用再释放工具；新的登录代际重新发现。取消、拒权或发现失败不自动重建业务会话。旧 `gea_gateway_catalog`、`gea_cube_query`、`gea_module_mcp` 已退场；历史 Session、草稿和证据保留。

GEA 通过 `geaMcp.identitySignal()` 投影当前身份代际。同身份资源刷新先准备新结果，期间保留仍获授权的 Schema。Core 公开提示组装接口等待正在进行的发布，覆盖业务首轮请求，注册成功后重新收集新 Schema。普通发现失败时不发布不可用的 GEA 方法，模型及其余工具可继续运行；未能确认授权的会话撤下旧工具，其他成功确认的会话保留各自工具。

Core 的 `agent/inbox/inserted` 新输入事件为获准 Agent 沿既有 GEA 服务重新发现元数据。并发输入与组装共用正在进行的发现，重新组装本身不触发重试；不增加后台重试定时器、次数预算或超时。调用方取消只结束自己的就绪等待，不中止共享发现。发布及清理异常保留原失败和回滚处理。身份变化先取消旧调用并退役其 Schema，再重新发现；恢复不重放业务查询，也不重建已撤销的授权。

个人 Agent 可选择一个可信的已安装 Cube 引用。Host 沿实际 Core 预设 revision 反查 owner 与 Consumer，按 `workbench` Consumer 发布获准的 MCP 查询工具，执行仍以当前服务端授权为准；不授予业务 profile、写入或页面动作。缺失、停用、删除或撤销的来源不能回退到其他 Consumer。见[可信引用](../../.agents/notes/implemented/feature/2026-10-04-selected-business-resources.zh.md#可信-cube-引用)。
