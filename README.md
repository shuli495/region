# 全球行政区划

基于 **Next.js + React + MySQL** 的全球行政区划查询与管理平台。中国数据来自民政部，海外数据来自 GeoNames 和 OpenStreetMap。

## 功能

- 浏览全球区划，切换界面语言，维护中国区划和自定义图标。
- 从 Git 数据包初始化或升级，三方合并本地修改，生成全量和增量发行包。
- 手动或定时检查民政部、GeoNames 数据，批量核对差异并确认发布。
- 按总版本追踪中国和海外子版本，查看日志、回退或重新应用变更。
- 创建、轮换、停用和撤销 API Key，按日期、Key 和接口查看用量、错误数和平均耗时。

## 快速启动

需要 Node.js 22.13+（推荐 24，使用内置 node:sqlite 暂存合并数据）、npm 和 MySQL 8+。

```shell
npm ci
cp .env.local.example .env.local
```

填写 `.env.local` 中的数据库连接参数并创建空数据库。启动会自动建表；登录后台点击“数据同步 → 数据包 → 初始化数据”，即可校验并导入随 Git 提供的最新全量包。已有数据无需重复导入。

```shell
npm run dev
```

| 入口 | 地址 | 访问方式 |
| --- | --- | --- |
| 控制面板 | [http://localhost:3099/](http://localhost:3099/) | 管理令牌登录 |
| API 文档 | [http://localhost:3099/docs](http://localhost:3099/docs) | 无需登录 |

未配置 `REGION_ADMIN_TOKEN` 时，启动会随机生成管理令牌并打印到控制台，重启后更换；配置后使用指定值，不限制长度或格式。页面刷新后需重新登录。

## 配置

Next.js 和 数据脚本均会读取 `.env.local`。完整示例见 [.env.local.example](.env.local.example)。

| 配置 | 说明 |
| --- | --- |
| `MINE_MYSQL_HOST` / `MINE_MYSQL_PORT` | 数据库地址与端口，默认端口 3306 |
| `MINE_MYSQL_DATABASE` | 数据库名称，默认 region |
| `MINE_MYSQL_USER` / `MINE_MYSQL_PASSWORD` | 数据库账号与密码 |
| `REGION_ADMIN_TOKEN` | 可选的固定管理令牌，留空自动生成 |
| `REGION_AUTO_UPDATE_ENABLED` | 启动时和每小时检查发行包，默认 `true` |
| `REGION_UPDATE_URL` | 远程数据包根目录，留空使用本仓库 main 分支的 data 目录 |
| `REGION_VERSION_CHECK_ENABLED` | 中国自动同步开关，设为 true 开启，默认关闭 |
| `OVERSEAS_SYNC_ENABLED` | 海外自动同步开关，设为 true 开启，默认关闭 |
| `REGION_RELEASE_DIRECTORY` | 发行目录，默认 data |
| `REGION_PACKAGE_DIRECTORY` | 本地维护日志的压缩文件目录，默认 tmp/local-patches |
| `REGION_EXPORT_ENABLED` | 本地修改日志导出，设为 false 关闭，默认开启 |
| `REGION_FULL_DIRECTORY` | 旧版快照导入和导出目录，默认 data/full |
| `OVERSEAS_PYTHON` | 采集解释器，默认 python3 |
| `OVERSEAS_DATA_DIR` | 缓存目录，默认 ~/.region/overseas |
| `OVERSEAS_RULES_FILE` | 自定义规则，默认 config/overseas/rules.json |
| `OVERSEAS_COUNTRIES` | 逗号分隔的国家代码，留空处理全部可用国家 |
| `OVERSEAS_COUNTRIES_PER_RUN` | 每轮国家上限，默认 24 |
| `OVERSEAS_OSM_INTERVAL_DAYS` | 历史 OSM 调度间隔，默认 7 天 |
| `OVERSEAS_DOWNLOAD_BYTES_PER_DAY` | 滚动 24 小时下载预算，默认 4294967296 字节 |
| `OVERSEAS_WORKER_TIMEOUT_SECONDS` | 采集超时，默认 3600 秒 |
| `GEONAMES_USERNAME` | 可选的在线补查账号 |
| `GEONAMES_API_URL` / `GEONAMES_API_TOKEN` | 在线接口地址和可选令牌 |
| `GEONAMES_CREDITS_PER_HOUR` / `GEONAMES_CREDITS_PER_DAY` / `GEONAMES_CREDITS_PER_WEEK` | 小时、日、周额度 |
| `GEONAMES_TOTAL_CREDITS` / `GEONAMES_CREDITS_EXPIRES_AT` | 总额度及到期时间 |
| `GEONAMES_CREDIT_POOL` / `GEONAMES_CREDITS_RESERVE` | 额度池标识和预留量 |
| `GEONAMES_LOOKUPS_PER_RUN` | 每国每轮补查上限，默认 100 |

数据库账号需要建表和结构升级权限。启动时自动创建同步、版本历史、授权 Key 和用量统计表。

## API 快速使用

初始化后进入“授权 Key → 创建 Key”，保存仅显示一次的完整密钥。将密钥放入当前终端的 `REGION_API_KEY` 变量，使用 `X-API-Key` 请求头调用。先查询根节点，再用大洲的内部 `id` 查询其下的国家。

```shell
curl -H "X-API-Key: $REGION_API_KEY" 'http://localhost:3099/region?size=100'

# 将 123 换成上一步返回的大洲 ID，查询国家列表
curl -H "X-API-Key: $REGION_API_KEY" 'http://localhost:3099/region?parent_id=123&size=100'

# 将 456 换成目标国家 ID，搜索其下的区划
curl -G -H "X-API-Key: $REGION_API_KEY" 'http://localhost:3099/region/search' \
  --data-urlencode 'parent_id=456' --data-urlencode 'keyword=朝阳'
```

成功时 `code` 为 200，列表的 `data.records` 返回区划对象，搜索返回含 `region_id` 的记录。若 `data.has_more` 为真，将 `data.next_after_id` 作为下一页的 `after_id`。参数错误返回 400，密钥无效或过期返回 401，数据库不可用返回 503，错误说明见 `data.message`。完整字段见 [接口文档](http://localhost:3099/docs)。

## 初始化数据

推荐直接启动应用，在后台“数据同步 → 数据包”中初始化。此操作只使用项目内的数据文件，不检查上游数据或消耗上游额度。失败任务可再次点击恢复；同步期间应保持服务运行。

新用户只需 [data/full](data/full/) 中的 release.json 和该清单列出的全部压缩分片。当前 v20261221 包含 1,452,121 个地区。应用通过 [data/schema/region.sql](data/schema/region.sql) 自动建表。初始化直接校验并导入最新全量，不读取历史补丁。

已有 v20261027 的用户可使用 [data/patches](data/patches/) 下的 v20261221.jsonl.gz 配合新版清单更新。连续增量齐全时从本地已保存的基准回放；增量缺失时使用最新全量作为目标，仍进行三方合并。文件损坏时会停止并报告校验错误。此次净变化为新增 289,985 条、修改 342,262 条、移出 122,320 条。

### 使用 Git 中的更新

### 自动更新 Git 数据包

已安装发行基准后，服务自动读取 `full/release.json`，下载并校验本地缺少或损坏的全量分片，复用已有分片。无冲突时自动应用，有冲突时进入「数据同步 → 数据包」处理。空库需先初始化，待确认的分析结果会保留，手动回退的版本不会自动重装。

在「配置 → 数据包自动更新」修改开关和地址，保存后直接写入项目根目录的 `.env.local`，下次检查生效，无需重启。后台保存需要项目根目录可写。这两项优先读取 `.env.local`，缺失时使用环境变量。

更换仓库时，在 `.env.local` 设置 `REGION_UPDATE_URL=https://raw.githubusercontent.com/OWNER/REPO/main/data`，也可使用相同目录结构的可信 HTTPS 镜像。设置 `REGION_AUTO_UPDATE_ENABLED=false` 可关闭自动更新。请确保发行目录可写。

### 手动安装 Git 数据包

1. 拉取仓库，部署新代码并重启。后台读取小型发行清单。数据包版本独立于本地数据库的发布记录，自己的修改不会使后续更新被跳过。
2. “数据同步 → 数据包 → 分析更新”。程序按已安装的发行基准、本地当前值和目标包最终值做三方合并。仅一边修改的字段自动采用该边，双方结果相同自动合并。差异按发行节点标识匹配，换码保留本地 ID；若新节点 ID 被自建节点使用，会另行分配并转换下级引用。
3. 同一字段双方修改且值不同时，可保持当前、采用数据包或为支持的字段填写自定义值。普通字段可批量决定。撤销、地区身份和归属变化单独确认；本地新增下级仍依赖被撤销地区时需保留父级或先迁移下级。
4. 点击“确认更新”直接生效。程序重新核对预览和数据包，原子更新区划、索引、来源关联和发行基准。选择保持当前后，下一版按新包原始值继续比对。若本地随后发生新修改，应先回退后续本地版本，再从“变更与发布 → 数据包 → 本地应用记录”整体回退或重放。

已安装的发行数据以压缩分块存入 region_edition_chunk，用于跨版本合并和整体回放。没有发行记录的非空库只有在内容与一个已知基准完全匹配时才自动关联，避免误认本地修改。历史本地日志、API Key、用量、定时配置和自定义图标不进入发行文件。海外 GeoNames 关联和搜索索引由接收方重建；来源例外、保留规则与父级映射随发行包传递。旧工作队列不随包分发。首次发行基线中中国根节点的历史坐标沿用原库值。

## 数据同步

### 定时设置

开启相应环境变量后，在后台“定时设置”调整计划。默认按北京时间每年 1 月 10 日 02:00 检查中国上一年数据，GeoNames 默认每 24 小时检查，失败默认每小时重试。计划保存在 MySQL 的 `region_sync_schedule` 表，服务需持续运行。

### 中国区划

民政部同步覆盖中国大陆省、地、县、乡四级；不覆盖港澳台下级和村/社区。失败任务保留断点，勿手工清理同步进度、修改日志和版本历史。

官方接口若对同一个乡级叶节点返回多个不同名称，会保留已知本地节点并记录来源矛盾，不任意选择其中一个名称；新增地区出现这种情况会停止并提示核对。名称日志使用精确比较，大小写和重音符号变化也会形成可分发的更新。

### 海外区划

“变更与发布 → 待处理”按国家汇总建议。已有名称替换、行政关系变化、国家级字段和坐标移动超过 5 公里的建议逐项确认。来源缺失超过 20 条且超过本地节点的 20%，或父级变更超过 20 条且超过 10% 时，暂停批量采纳。来源缺失时保留原记录。全量重建时无法确定父级的来源记录会单独存入 region_overseas_exception，来源发生变化后重新核对。无法对应的旧节点按原 ID 保存到 region_overseas_archive。

“已复核”展示与当前记录指纹匹配的核实意见和链接。采纳后可撤回，正式数据在确认发布后生效。单国任务的“重新获取来源”会重新采集和核对，已进入待发布的国家需先处理已采纳批次。`npm run data:sync-overseas -- --cached` 使用已校验的本地 GeoNames 快照重算所有可用国家，可追加国家代码限制范围。

海外同步在后台“数据同步 → 海外区划”操作，支持全部或单国家检查/恢复、额度展示和冲突处理。确认发布后形成 `scope=3` 的海外版本，中国版本继续使用 `scope=2`；发布历史会标记范围，可以分别回退和重新应用。已回退的海外版本需要重新应用后再继续同步，防止后台立即覆盖回退结果。

本地运行需 Python 3.9+，采集进程使用 macOS/Linux 文件锁；Windows 可使用 Docker。安装文件处理依赖：

```shell
python3 -m venv .venv
.venv/bin/python -m pip install -r scripts/overseas-requirements.txt
```

本地在 `.env.local` 设置 `OVERSEAS_PYTHON=.venv/bin/python`，也可指向其他已安装依赖的解释器；未指定时使用 `python3`。Docker 镜像已包含这些依赖。缓存默认写入 `~/.region/overseas/`；Docker 部署可挂载持久卷并通过 `OVERSEAS_DATA_DIR` 指定目录，避免容器重建后重新下载大型国家快照。不要让多个独立服务在没有共享数据库锁的情况下共用该目录。

也可以在源码目录执行单次同步（可选国家代码）：

```shell
npm run data:sync-overseas -- AL
```

该命令会实际更新 `.env.local` 指定的数据库；只下载和预览可使用开发用的采集脚本，不能把数据库初始化导入器用于日常同步。

#### 免费数据与额度

新任务仅使用 GeoNames 国家文件和每日主记录、名称增量。历史 OSM 编号和已有快照保留供追溯，已有批次按其来源复核。对待核对国家使用“重新获取来源”以建立新的 GeoNames 快照。

免费文件下载不消耗 GeoNames Webservice credits；下载和处理仍占用网络、磁盘及 CPU。默认共享每日 4 GiB 下载预算，首次全球同步还需下载各国 GeoNames 文件，可提高 `OVERSEAS_DOWNLOAD_BYTES_PER_DAY`，或先通过 `OVERSEAS_COUNTRIES=AL,IE,TR` 限定范围；额度不足会等待后续恢复。不要把这些值当作服务商提供的保证额度。

大文件保存下载断点和来源校验信息，重试或重启后只继续传输同一来源版本的剩余内容；来源版本变化时重新下载。实际收到的字节都会计入下载预算，未完整下载的文件不会用于更新数据库。

GeoNames API 只补查来源文件中缺失的已有编号。设置 `GEONAMES_USERNAME` 并启用账号的 Free Web Services 后即可使用；留空仍可完成免费文件同步。按配置的小时、日、周、总 credits、有效期和预留量共同限制，所有实例共享 MySQL 记账，缓存命中不重复扣费。请求失败保守记账；服务商返回超额时持久暂停相应账号。采用滚动时间窗口，比日历重置更保守。购买付费服务后配置对应的 `GEONAMES_API_URL`、可选 Token 和实际额度；开始新购买的独立 credit 池时再更换 `GEONAMES_CREDIT_POOL`，不能靠更换标识绕过同一账号的限制。账号若同时供其他程序使用，请设置预留量并以服务商用量为准。

默认每轮处理最多 24 个到期国家，每国最多补查 100 个未缓存编号；按等待时间和国家优先级排序，额度不足保留进度。GeoNames 缺少连续日增量时重建该国家全量基线。确认发布后，更新、搜索索引、日志和版本在同一个数据库事务内提交。

#### 国家层级与冲突

默认按 GeoNames ADM1–ADM5 依次映射为内部等级 310、510、610、710、810。复制 [规则示例](config/overseas/rules.example.json) 到 config/overseas/rules.json 后，将 `XX` 替换为目标国家的两位大写代码，按需修改 `levels.geonames` 映射。旧库推断的层级与来源权重不参与新批次决策。行政归属依据 GeoNames 行政代码，居民点仅更新属性。已有内部编号保持稳定，新增使用 gn:编号。

没有来源编号时，同父级唯一匹配还需多名称印证或近距离坐标支持。旧库同名一级区划位于其他层级时先核对，避免重复建立整棵树。来源缺失、历史区划和本地编辑进入复核，跨层级变更需确认。新增超过本地节点的 20% 且多于 20 项时暂停批量采纳。

海外同步不处理中国、港澳台根节点及其下级，不自动翻译或猜测缺失名称，不接入大模型自动生成 SQL。显示的经纬度为来源点或区域内代表点，不用于单独证明行政归属。

## 变更审核与发布

日常编辑、同步、冲突处理和版本发布可在后台操作。手动修改保存后，进入“变更与发布 → 待处理”预览并确认发布；回退只支持有修改日志的版本。存在未归档修改或草稿时，先完成归档发布，再进行自动升级或版本回退。

来源同步与手动编辑统一采用“准备变更 → 核对差异 → 确认并发布”。保存编辑或冲突决定不会改变正式区划数据。中国按同步批次发布。海外按国家查看建议，选择独立项目或低风险分组采纳并预览，确认后发布；未采纳项目保留，可勾选新增父级和联动下级一起预览，也可从待发布列表追加变更。撤销原区划前会校验全部下级已经迁出。多个批次可按海外、国内顺序批量发布，失败时从未完成批次继续。无变化不生成空版本。

- **数据同步**：中国和海外统一显示等待中、进行中、待确认、已完成、异常。选择来源检查更新，通过“查看变更与发布”进入待处理列表。海外待确认国家不阻止其他国家检查。
- **变更与发布**：“待处理”汇总手动修改和同步批次，有差异时先核对，再预览并发布。发布后可在“发布历史”查看版本。操作记录支持下拉选择已有版本或手动输入版本号。手动编辑自动形成待发布批次，无需人工选择数据库日志归档。Logo 属于独立的展示设置，单独保存并即时生效。
- **处理差异**：字段对照、按原因/来源父级筛选、每页50项、当前页或跨页全选、批量保留/采用来源/删除/撤销。跨页选择固定当时的项目与决定；变化后要求重新选择。单批后端最多500项事务，返回成功与失败数量，失败不会静默忽略。
- **父级映射**：从同一国家的本地节点中选择对应父级，保存映射后重新核对共同依赖；修正映射不会自动发布区划数据。
- **发布保护**：预览指纹和行基线复核、已有决定防覆盖、事务内更新正式数据/版本/日志、重复提交幂等。增量包生成失败可重试，不会重复应用区划变更。
- **历史遗留**：旧流程已经生效但未归档的修改通过“归档历史修改”补齐记录；不将这些历史数据伪装为未生效草稿。旧海外部分发布保留既有正式版本，剩余差异按新流程处理。

新增表由幂等启动建表与 `data/schema/region.sql` 同步维护：`region_change_review` 保存待发布批次，`region_review_item` 保存前后行快照，`region_overseas_parent_map` 保存已确认的父级映射，`region_overseas_run` 保存历次检查与处理记录。预览复用现有数据校验与事务，通过保存点回滚正式数据写入，仅持久化候选快照；因此预览可能消耗自增ID，但不会暴露未发布数据。

## 总版本与子版本

中国（`scope=2`）、海外（`scope=3`）分别保留自己的数据子版本。`region_global_version` 保存内部操作序号、发布时两边的原始快照、本次修改所属子版本和有效状态。除初始化外，每个总版本只承载一个范围的一次实际修改；同一事务包含两边或连续多个子版本更新时，按修改拆成多个总版本，仍随数据一起提交或回滚。没有版本变化不会生成总版本。

回退是撤销对应修改：将原总版本标记为已撤销，不生成新编号。重新应用恢复原总版本，不新增编号，并沿用原有数据前置条件和冲突检查。新修改使用未占用的新编号，不复用已撤销的有效历史编号。当前总版本取最新的有效总版本；另一边即使撤销了较早修改，只要当前总版本承载的修改仍有效，就保留该编号，并按 `data_version` 重新关联两边的有效子版本。原发布快照和子版本修改日志保持不变。

首次启用会从原发布记录补齐总版本历史；迁移同时清理旧逻辑错误生成的“回退版本”和重复的“重新应用版本”。历史上把两次实际修改合并成一个总版本的记录会按原子版本发布记录拆分重建。启动迁移在更新锁和事务内执行，不改变正式区划数据。

发布历史采用单轴时间线：红点表示关联中国子版本，蓝点表示关联海外子版本，半红半蓝表示两边都有。当前总版本完整显示两个有效子版本；同一子版本只在最近关联的节点下展示。已撤销的修改仍可查看和按前置条件重新应用，不参与当前总版本计算。顶部同步概览和操作记录下拉均按有效总版本更新关联。

## 生成发行包

1. 先在“变更与发布”确认本地变更。每天可多次本地发布。
2. 打开“变更与发布 → 数据包”。首次点“生成全量包”，以后点“生成增量并刷新全量包”。按北京时间 vYYYYMMDD 命名，每天最多发行一次。
3. 每次发行都刷新 data/full/。分片按 continent、country、国内 cn 和海外 ot 的省、市、区、街道、村级划分；version 分片保存版本及来源信息。每片最多 10 万个地区，压缩后超过 8 MiB 继续拆分。文件名后缀是内容摘要，内容相同的分片可以复用。
4. 首次发行以后，每次只在 data/patches/ 新增一个 vYYYYMMDD.jsonl.gz，记录相邻两次发行之间的净变化。前置版本保存在清单和包头。旧更新文件保持原样。全量和增量分别回放校验通过后切换 release.json，清理被替换的旧分片。
5. 将 data/full/ 和 data/patches/ 一起提交 Git，包含分片删除记录。首次分发同时提交应用代码和 data/schema/。本地维护日志 tmp/local-patches 无需提交。

## 部署

### Node.js

```shell
npm run build
npm start
```

默认端口为 3099。生产环境建议通过反向代理提供 HTTPS。

### Docker

从示例创建独立配置，填写容器能访问的数据库地址和凭据。Docker Desktop 访问宿主机 MySQL 可使用 `host.docker.internal`。保持容器路径独立于开发机的虚拟环境和缓存目录。

```shell
cp -n .env.local.example .env.docker
# 编辑 .env.docker 后执行
docker build -t region .
docker run --env-file .env.docker -p 3099:3099 \
  -e OVERSEAS_PYTHON=/opt/overseas/bin/python \
  -e OVERSEAS_DATA_DIR=/home/node/.region/overseas \
  -v region-overseas:/home/node/.region/overseas region
```

Docker 镜像包含应用、全量和增量数据包，空库也可从后台初始化。自动更新写入容器内的发行目录，可挂载持久卷保存下载的数据包。要在容器内生成 Git 发行包，请把仓库的 data 可写挂载到 /app/data，并确保 node 用户有权限。示例中的命名卷用于持久化采集缓存。

## 备份与恢复

升级前暂停编辑和同步，等待发布结束，备份整个 MySQL 数据库，单独保存环境配置和自定义规则。恢复时先将备份导入独立空库，使用对应版本的服务连接，核对已收录地区数、发行基准、发布历史和授权 Key 后再切换。Git 发行包只分发区划及关联数据，恢复 API Key、用量、审核记录和定时设置需要数据库备份。

若需保留本地导出日志，请备份 `REGION_PACKAGE_DIRECTORY`，容器部署时为该目录挂载可写卷。海外缓存可重新下载，保留缓存可以复用快照并减少下载流量。

## 项目目录

| 路径 | 用途 |
| --- | --- |
| `app/region/`、`app/version/` | 公开查询和后台管理接口 |
| `app/service/`、`app/common/` | 业务逻辑、数据处理、公共类型和版本定义 |
| `app/ui/`、`app/docs/`、`public/` | 管理后台、接口文档和静态资源 |
| `config/` | 数据库配置和海外规则示例 |
| `data/schema/`、`data/full/`、`data/patches/` | 表结构、当前全量包和增量历史 |
| `scripts/`、`test/` | 数据工具和自动化测试 |

## 开发验证

```shell
npm run typecheck
npm test
```

MySQL 集成测试需指定独立测试实例（root、无密码）；未指定时跳过集成测试。测试会创建并删除专用临时数据库。

```shell
MCA_TEST_SOCKET=/path/to/test-mysql.sock npm test
```

也可以通过 TCP 同时运行国内和海外集成测试，端口替换为独立测试实例的端口。

```shell
MCA_TEST_PORT=33316 OVERSEAS_TEST_PORT=33316 npm test
```

海外 PBF/增量解析与几何重建验证：

```shell
.venv/bin/python test/overseas-source.test.py
```

手动排查民政部接口时，可执行 `node scripts/test-mca-api.js --code 11 --year 2025 --maxLevel 2`。该命令会请求外部服务。

## 历史兼容

以下命令仅用于从旧 SQL 重建历史基线。日常安装和升级使用上文的数据包流程。

旧版原始 SQL 转换工具仍可用于重新制作基础数据（原始 SQL 由 Git LFS 管理，先执行 `git lfs pull --include="scripts/legacy/sql/*.sql"` 下载真实文件）：

```shell
# 生成原始导入文件（输出到 tmp/region-data）
npm run data:build

# 自动建表、导入基础数据，并按版本顺序应用 scripts/legacy/patches/ 下全部 JSON 补丁
npm run data:load -- --input tmp/region-data
```

导入器只接受空表及无版本历史的数据库。基础数据和全部补丁在同一事务中导入，失败会回滚，可修正后重试。旧格式导入文件需重新运行 `npm run data:build` 生成。数据结构见 [建表文件](data/schema/region.sql)，已核验的修正保存在 [scripts/legacy/patches](scripts/legacy/patches/)。

## 数据来源与许可

官方数据与说明：[GeoNames](https://download.geonames.org/export/dump/readme.txt)（CC BY 4.0）、[OpenStreetMap](https://www.openstreetmap.org/copyright)（ODbL）、[Geofabrik 增量说明](https://download.geofabrik.de/technical.html)。对外提供数据时应保留相应来源与授权说明。

项目代码采用 [MIT 许可证](LICENSE)。
