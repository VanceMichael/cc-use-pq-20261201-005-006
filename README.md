# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 接续试配 | `pledgeSuccession`、`confirmSuccession`、`cancelSuccession`、`arrangeAlternative` | 接续登记携带下一户 `caseId`/版本、在借案件 `borrowerCaseId`、`assetId`/版本、`slotId`/版本、`promisedReturnAt` 和 `inspectionMinutes`。确认仅需案件版本；取消填写原因；替代安排填写 `alternativeAssetId`/版本、`alternativeSlotId`/版本和原因。 |
| 续借 | `requestRenewal`、`decideRenewal` | 续借申请填写 `requestedDueAt` 和原因；审核填写 `approved`、`note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 接续试配与续借

器具仍在原家庭手中时，受理员可以为下一户登记**接续试配承诺**（`pledgeSuccession`）。这是一笔有条件的预约：系统核对下一户的评估与器具匹配、时段类别和目标日期，并要求试配开始时间不早于承诺归还时间 `promisedReturnAt` 加上必需检查时间 `inspectionMinutes`（即 `expectedReadyAt`）。承诺期间器具仍记在原家庭的借用下，时段进入 `pledged` 状态且不进入普通预约候选；下一户案件保持 `assessed`，接续信息挂在案件的 `succession` 上。

- 现借户通过 `requestRenewal` 提交续借。审核（`decideRenewal`）未通过前，催还、逾期与待办一律仍按交接回单上的初次约定截止日 `dueAt` 计算；批准后把最终同意的截止日记入回单 `agreedDueAt`，两者同时保留，此后催还按有效截止日（`agreedDueAt` 优先）计算。
- 续借占用的时间会让器具无法在接续时段前就绪时，批准会被拒绝（`succession_conflict`），接续不会被暗中挪动。受理员可先用 `arrangeAlternative` 为下一户登记符合评估的替代器具与时段（原承诺保留为 `replaced` 记录），再批准续借；也可以用 `cancelSuccession` 明确取消，让家庭改接受替代或终止安排。
- 器具实际提前退回（`acceptReturn`）时，尚未决定的续借自动置为 `void`，旧的审核决定无法再覆盖真实交接；接续看板按实际退回与清点结论重新判断能否确认。
- 清点不通过、停用通知未解除，或检查延长导致器具在试配时段之后才开放（`availableSince` 晚于时段开始、时段已过）时，承诺与后续安排责任仍保留在案件上，`confirmSuccession` 会被拒绝，工作人员需安排替代或明确取消。
- 接续可确认后，`confirmSuccession` 把它转成普通预约（案件 `reserved`、器具 `held`、时段 `held`），随后沿用既有的试配与交接流程。

## 查询与检查

`/desk` 按角色给出待办，`/cases/<id>` 查看申请（含 `renewal`、`succession` 以及在借案件的 `impactedSuccessions`），`/cases/<id>/plans` 查看适配候选，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量（库存项以 `pledgedTo` 标出接续承诺，`availableSince` 表示器具实际开放时间），`/calendar?from=…&until=…` 查看时段，`/exceptions` 查看逾期与待检查记录。`/custody` 按回单追踪交接和归还，回单同时给出初次约定 `originalDueAt` 与最终同意的 `agreedDueAt`，并列出受该笔借用影响的接续 `impactedSuccessions`；`/custody/receipts/<id>` 按编号查询。`/successions` 是接续看板，受理、排班、柜台和库管都能看到每条承诺当前能否确认（`confirmable`）、不能确认的原因、预计就绪时间与器具实际开放时间。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。报表区间左闭右开，当前待办按当前已提交数据计算。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回以及关停重开后的回执。
