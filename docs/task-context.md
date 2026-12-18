# Task context / 任务交接

The scheduler still evaluates the complete graph. The two member backends share the current contract, summaries of completed direct inputs and explicitly linked evidence. No model is called to summarize ancestors. DSH does not repeat resident rules when the member persona already carries them. Codex processes are ephemeral and must receive their contract on every turn.

完整任务图仍用于调度，交接只取当前合同、已完成的直接前置和明确关联的质量证据。上游可以用 handoffSummary 提供短交接，output 仍保存原始报告。不用额外模型总结。普通摘要过长时保留首尾，先保留每个输入的 ID、状态及裁决，再公平分配剩余空间。返修、复审和集成所需的明确来源、缺陷和工件证据单列。

## Settings / 管理员配置

Optional example, beside the existing codex block. A workspace entry must use a real, canonical directory. Overrides can only reduce owner budgets. The default values below apply to both backends.

以下配置在已有 codex 配置同层添加。工作区规则合并到原有 execution.workspaces 列表，路径替换为实际目录，不要重复声明同一路径。工作区只能收紧预算。

~~~yaml
context:
  maxDependencyChars: 3000
  maxPerDependencyChars: 1000
  maxTeamGoalChars: 1200
  maxProtocolChars: 800
  maxHandoffChars: 1500
  maxReads: 3
  maxReadChars: 2000
  maxPromptChars: 128000
execution:
  workspaces:
    - path: /srv/project
      context: {maxDependencyChars: 1800, maxReads: 1}
~~~

The input index and mandatory evidence cannot be silently discarded. Free-form goals and protocols are treated as mandatory original text if no safe summary is supplied: their thresholds flag overflow, not permission to cut instructions. Set maxReads to 0 to disable history. If the full payload exceeds maxPromptChars, shorten the contract or adjust owner policy. All sizes are Unicode code points, not tokens.

预算以 Unicode 码点计数。前置索引本身超额时保留必要标识、去掉可选摘要。目标或协议可能包含禁止事项，超过提示阈值时标记并保留必要原文，不当成硬截断；总载荷上限另行检查。无效或失效的集成证据、无法确认的返修来源和过长的任务合同需要队长处理。仅为待执行返修补充来源可使用 amend_task 的 findingSourceTaskIds 和 reason。修改合同不绕过写入审批。

## Member access / 队员信息范围

- Member status shows a minimal task directory and the member's own work. Full reporting stays with the captain. This changes the member status schema: consumers must handle absent output, evidence and attempt fields. This is a plugin-tool boundary, not DSH filesystem isolation.
- A matching host receipt can shorten a DSH claim in the same admitted step. Cold or ambiguous claims fall back to the full current handoff. To refresh, call agent_teams_claim_task with task_id and refresh_context:true.
- To read one authorized page, also supply the current attempt_id, context_source (a completed ancestor or explicitly authorized quality source), context_field and context_offset. Fields: output, findings, changedPaths, acceptanceResults, commandsRun, reviewedArtifacts. Start at zero, then use nextOffset. Pages are not arbitrary file reads. Codex may instead return a JSON object with only contextRequest: {sourceTaskId,field,offset}. The host checks ownership, source version, offset and quota; the next normal turn carries the requested evidence. A request on the last turn needs explicit resume. Resume does not renew the attempt's read quota.

队长仍可查看完整审计记录。队员的状态工具只显示协作目录、本人的任务和消息，不再返回其他任务的尝试令牌、完整结果和补充证据。DSH 确认本轮实际收到相同内容才省略重复认领；冷恢复、版本变化或证据不明时返回完整当前交接。按需检索仅针对授权任务与字段，不允许通过路径读取文件。每次尝试独立计额，最后一轮补证请求保留到显式恢复。此功能不改变 DSH 宿主文件权限。

## Web inspector / Web 面板

The inspector shows the latest five handoff events (up to 32 recorded per task). Queued, tool-returned, CLI-completed and failed deliveries are distinct. Counts cover plugin handoff text including wrappers, not resident personas, provider caches or full conversation history. Legacy records without counters are marked unavailable.

任务详情记录最近 32 条交接事件、显示最近 5 条。区分入队、工具返回、CLI 返回与交付失败；队列接受不等于模型消费。计数仅针对交接文本，不含系统提示、旧会话和历史缓存；不依据字符数推算真实 Token 或费用。旧任务无记录时显示未提供。
