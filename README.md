# 湾岸借还服务

柜机可以代表异地运营方接收共享充电宝。服务将用户的租赁费用、柜机保管和运营方之间的接收费分别登记，以同一份入柜凭证衔接。样例采用合成记录，不连接真实柜机、支付服务或外汇服务。

## 启动

运行环境为 Node.js 22.16 至 22.x。开发机初次准备使用仓库锁定的 npm 依赖。依赖已准备时，直接执行：

```sh
npm run build
npm test
npm run acceptance
```

验收启动一个本地 HTTP 服务和临时 SQLite 数据库，验证异地入柜、原计费版本、汇率暂缺及补录、跨日出单、申诉部分退款、方向暂停后的替代归还与减费、补录解除不回写已签发事实，以及重启恢复。数据库在验收结束后清理。

正式入口为 `npm start`。在服务运行目录外建立访问配置文件，内容是一个 JSON 数组，每项包含 `scope`、`id` 和 `token`。凭据由部署方生成，文件只允许服务账号读取。设置 `ACCESS_FILE` 指向它，`DB_PATH` 指向数据库，`PORT` 默认 8080，`HOST` 默认 127.0.0.1。读写 SQLite 的服务进程对数据库目录需有权限。SQLite 默认开启外键、WAL 与事务。首次启动初始化数据库，后续启动沿用同一个文件。对外监听时由部署方配置 TLS、客户端接入和访问限制。

## 业务口径

- 所有办理时间使用 Unix 毫秒，结算日以北京时间零时划分。操作接口接受受信任柜机和柜台提供的办理时间，不从服务接收时间推断何时入柜。
- 借出占用单个设备，同一客户同时只可持有一笔未还借单。开单时保留出借方计费版本及当时有效的互认协议。计费给出一次免费时间，从免费结束后按 24 小时切段，每段按计费间隔向上取整，然后应用单段和整单封顶。所有金额是相应币种的最小整数单位。
- 本方可接收的柜机与异地方分别判断。新借单只继承在借出时生效的互认协议。已签发的借单在其存量接收窗口内仍可归还到协议接收方。实际空槽及柜机停用状态在入柜动作里再次核对。窗口均采用起点含、终点不含。
- 联网管理员可对单个互认方向（出借方、接收方与接收地区）登记有时间范围的暂停。暂停开始后的新借单不再继承该方向承诺；暂停前签发的旧借单保留签发时的协议与计费版本，在暂停窗口内归还该方向会被拒收，柜机恢复或暂停补录解除后仍可按原承诺入柜。暂停与解除都留存开始、恢复时间和说明，补录解除不回写此前已经签发的账单与接收清单。
- 用户在暂停窗口内到被暂停的接收柜机时，由该柜机登记到场凭据，同一借单、柜机和到场时间的重复登记只返回冲突，不会产生第二次减费。借单正式入柜时，以最早一次有效到场、原柜恢复时间和实际入柜时间三者的先后关系核定减费窗口：到场至「原柜恢复与实际入柜的较早者」之间的等待时间不计租费，实际入柜或原柜恢复之后继续占用的时间仍按借单签发时的原价计算。替代归还点必须在当时仍有互认资格且有空槽；只查询可归还站点不产生凭据。
- 用户账单同时保留原价账单、按减费窗口重算的实际账单、实际计费时段与减费理由（到场凭据、暂停记录、拒收柜机、到场/恢复/入柜时点）。接收费仍按实际接收设备的柜机所属运营方和入柜凭证登记，暂停减费只影响用户租费，不改变运营方之间的接收费用。
- 异地或损坏设备进隔离槽。归属方可发起调回，原柜机交出后设备进入运输中，目标柜机复核收回后才重新占用槽位。异地柜机检验只能登记状态，不能放行他方设备。归属柜机经有效检验才能重新借出损坏设备。
- 正式入柜时停止用户计费。接收费按借出时承诺计算，若需换币则按实际入柜时间的汇率进行最小单位四舍五入。缺汇率不影响入柜和用户账单，只让该笔接收费等待补录。支付由柜台登记凭据，费用金额和接收服务费各自独立。
- 清算单只纳入该日尚未出单的同方向接收费，日结束前不能建立。出单后成员与金额冻结。迟录的同日归还可进入增补单，旧单继续有效。接收方确认时复核单据成员和总额。
- 用户可就已归还的借单发起申诉。同笔同类申诉一次只允许一条待处理，原出借方可以审核退款或驳回。退款受实际收款余额约束，保留收款及退费记录，接收费仍按原凭证。
- 运营日报将入柜、收款和退款各自按其实际办理日汇总。会计复核能区分待汇率、待出单与已出单，发现设备保管重复或缺失、账单退款合计和清算金额差异。

## HTTP 接口

除 `GET /health` 外，提供 `Authorization: Bearer <凭据>`。所有 POST 接受 JSON 对象并需要 `Idempotency-Key`。同账号、接口和请求标记的相同内容只执行一次，重试回读原响应。相同标记下改变内容会返回 409。请求失败时状态和业务写入一并回滚。成功响应使用 `data`，写接口还返回 `replayed`。失败响应使用 `code`、`message` 和可选 `details`。

| 办理角色 | POST 路径（均以 `/v1` 开头） | 请求字段 |
|---|---|---|
| 联网管理员 `network` | `/operators` | `id,name,region,currency` |
| 联网管理员 | `/stations` | `id,name,operatorId,region,mode,slots` |
| 联网管理员 | `/agreements` | `id,origin,host,hostRegion,effectiveAt,endsAt,hostFee,honorUntil` |
| 联网管理员 | `/direction-suspensions` | `id,origin,host,hostRegion,startsAt,note`，恢复时间留空表示暂停仍在持续 |
| 联网管理员 | `/resume-suspension` | `id,resumeAt,note`，用于现场恢复或补录暂停解除 |
| 归还柜机 | `/arrivals` | `id,rentalId,stationId,arrivedAt,note`，登记暂停窗口内的现场拒收到场 |
| 归属运营方 `origin` | `/devices` | `id,ownerId,model,stationId,slot` |
| 归属运营方 | `/tariffs` | `id,operatorId,startsAt,endsAt,graceMinutes,stepMinutes,stepFee,dailyCap,totalCap` |
| 柜机 `station` | `/station-mode` | `stationId,mode`，模式为 `online`、`return_only` 或 `closed` |
| 出借柜机 | `/borrow` | `id,customerId,stationId,at` 和可选 `deviceId` |
| 归还柜机 | `/return` | `id,rentalId,deviceId,stationId,slot,receivedAt,damageReported` |
| 运营方 | `/collection` | `rentalId,receipt,amount,at` |
| 财务 `finance` | `/rates` | `id,from,to,startsAt,endsAt,numerator,denominator` |
| 财务 | `/convert-fee` | `rentalId` |
| 财务 | `/close-clearing` | `id,originId,hostId,periodStart,at` |
| 接收运营方 | `/ack-clearing` | `id,at` |
| 用户 `customer` | `/claims` | `id,rentalId,customerId,category,at,description`，类别为 `charge`、`condition` 或 `recognition` |
| 出借运营方 | `/resolve-claim` | `id,decision,amount,at,resolution`，决定为 `declined` 或 `refund` |
| 设备归属方 | `/transfers` | `id,deviceId,fromStation,fromSlot,destination,at` |
| 原保管柜机 | `/handover` | `id,deviceId,at` |
| 接回柜机 | `/receive-transfer` | `id,deviceId,slot,conditionConfirmed,at` |
| 设备归属方 | `/cancel-transfer` | `id,note` |
| 柜机 | `/inspection` | `stationId,slot,passed,note` |

读取入口也在 `/v1` 下：

- `/estimate` 接受 `stationId,at` 和可选 `durationMinutes`。`/return-options` 接受 `rentalId,at`。`/rental` 按 `rentalId` 读取原借单、入柜凭证、到场凭据、账单（原价口径、实际计费时段、减费理由）及申诉。
- `/suspensions` 接受 `at` 和可选 `originId`，回查当时已生效的方向暂停及其恢复时间；运营方角色只能查本运营方作为出借方的记录。
- `/inventory` 按 `stationId` 读取空槽、隔离槽及可借数。`/transfer-inbox` 读取柜机当前待交出或待接回调回单。
- `/overdue` 接受 `operatorId,at` 和可选 `days`。`/claim-worklist` 读取出借方待复核申诉。待办支持 `after,limit` 游标。
- `/clearing` 按 `originId,hostId,periodStart` 查看接收费用。`/statement` 按 `id` 读取清单及复核结果。`/operation-day` 按 `periodStart` 查看当前运营方日报。
- `/audit` 供管理及财务稽核。`/activity` 供联网管理员按 `subject,after,limit` 顺序回查写入动作。

地区使用 `GD`、`HK`、`MO`，币种使用 `CNY`、`HKD`、`MOP`。柜机的凭据编号使用柜机编号，运营方凭据编号使用运营方编号，用户凭据编号使用借单账户编号。验收所用的凭据由测试临时生成。
