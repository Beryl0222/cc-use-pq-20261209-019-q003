# 松柏杯正赛与递补工作台

松柏杯是一场虚构网球赛。这个工作台用赛事工作人员交接的原始记录重建报名、正赛名单和首轮对阵。它只使用本地合成数据。所有分钟数都以同一赛务日的开始为零点。

## 运行

需要 Node.js 22 或更新版本。安装锁定依赖用 npm ci。npm test 编译项目并运行测试，npm run acceptance 用一个临时目录办理初版和递补名单、分片复算并对照原件。npm run acceptance:protection 用临时目录办理两种证明的核验、签发、同分钟复算与撤销到达后的重新预览。npm run build 后可用 npm run desk -- <操作> 调用工作台。

## 原件和规则

赛务规则是 JSON 对象，包含 event、issuers、qualificationIssuers、rankingIssuers 和 divisions。每组独立设置 id、slots、protectedSlots、inviteSlots、opens 和 closes。slots 为 2 至 128 之间的二次幂。受保护与外卡名额之和须小于总席位。报名窗口包含 opens，排除 closes。qualificationIssuers 与 rankingIssuers 分别列出赛务认可的资格证明开具机构和排名证明开具机构（各为 1 至 50 个标识符，可缺省；两者皆空时工作台沿用报名原件声明的通道，不做证明核验）。

清单 JSON 的 files 数组每项给出唯一的短标签 name 和相对清单目录的 file 路径。保留标签、原件和清单，以便查回签发时引用的字节。可用 --width 改变读块字节数，默认 65536。每条记录由十进制 UTF-8 字节长度、冒号、JSON 内容与一个逗号组成，记录之间无换行或空格。头为 kind=open、schema=1 和 event、issuer、edition。尾为 kind=close、count 和 body，后者是全部业务记录 JSON 内容字节拼接后的 SHA-256 十六进制摘要。测试的 material.ts 包含合成样本和用 makeFile 生成原件的例子。

报名 kind=enter 的字段为 id、division、version、at、name、lane、rank 和 citation。lane 为 direct、protected 或 invite。普通报名的 citation 是 null，其余通道必须附编号。撤回 kind=withdraw 只有 id、division、version 和 at。当前编号按组和报名人递增，原经办方保有更正权。同一个引用编号不能被另一份报名占用。摘要损坏、尾部截断、来源版本竞争及相同版本的冲突应交给经办人处理，影响正式签发。可明确归因的业务拒绝，例如在截止分钟提交更正，会出现在预览里，其他无争议报名仍可使用。

保护凭证编号由报名的 citation 给出，而资格窗口与保护名次来自两种分别送达、同样沿用长度记录信封（open/close、count 与 body 摘要不变）的材料。证明记录的 kind 为 qualification（资格证明）或 ranking（排名证明），字段为 citation（凭证编号，与报名 citation 相接）、id（选手）、validFrom 与 validTo（有效分钟范围，包含起点、排除终点）、received（收到分钟）、version（证明版本）、issuer（开具机构）；ranking 记录还必须带 rank（保护名次）。记录也接受常见别名（credential/player/validStart/validEnd/receivedAt/organization 等，范围可写成 [from,to] 或 {from,to}），缺省 issuer 时回退到文件头 issuer。两种材料可乱序到达、重送（字节相同的重送合并为同一事实并保留全部记录范围副本）或来自不同分站（文件头 issuer/edition 用于原件去重与竞争隔离，记录里的 issuer 才对照规则的证明机构名单）。只含证明记录的清单文件不进入报名机构齐套核算。

## 保护核验

核验以一个签发时点 T（preview 可用可选 --minute 给定拟签发分钟，缺省按全部记录均已收到；issue 取 --minute；verify 用每份档案自己的签发分钟复算）为界：

- 只采用 received ≤ T、且记录 issuer 属于该 kind 对应规则名单的证明。
- 同一 (kind, citation, issuer) 内，已收到的最高 version 为现行版本，低版本视为被同机构后续版本撤销（superseded）；更高版本若 received > T，在 T 时点尚未到达，不能撤销旧版本。
- 同一机构同一版本给出实质内容冲突（选手、范围或名次不同）时，该版本判 version_conflict，不产生采用版本；同一 citation 出现在不同选手身上判 player_conflict；证明选手与报名 id 不一致判 player_mismatch。
- 范围按报名发生时点 entry.at 检查：validFrom ≤ at < validTo，资格与排名两份范围都要覆盖。
- 两份证明同时有效时，报名以排名证明的 rank 作为保护池排序名次、按 protected 通道参加；任一证明缺失、未授权、未收到、冲突或范围不覆盖时，该报名回落到 direct 通道，仍用报名原件的 rank 按普通排名参加，其 protected 声明保留为 declaredLane 并在决定里给出原因。未用满的保护名额按既有规则转给普通通道。

决定原因使用稳定代码：missing_qualification、missing_ranking、issuer_unauthorized、not_received、version_conflict、player_conflict、player_mismatch、window_out_of_range、missing_citation，以及原件层面的 proof_source_competing、proof_source_unclosed。preview 的 report.protections 给出全部凭证台账（含每个候选版本的状态与记录范围）和每位 protected 报名的决定；protectionIssues 汇总原因计数。

## 签发与递补

| 操作 | 参数与结果 |
| --- | --- |
| preview | --rules 与 --sources，可选 --minute（保护核验的签发时点）。查看可签发状态、全部来源、未接收原因、保护凭证台账与逐人决定、初始分组与对阵。 |
| trace | --rules、--sources、--entrant 与 --division，可选 --minute。查看报名版本、旧原件范围、保护决定（含采用的证明版本与字节范围）、证明原件来源和当前席位或候补位置。 |
| protections | --rules 与 --sources，可选 --minute。只输出保护核验报告：proofSources、credentials（各凭证两种证明的候选版本/状态/原因）、decisions 与 issues。 |
| issue | --rules、--sources、--name、--minute 与 --out。生成一份新的初版档案，输出路径必须不存在；保护决定按 --minute 复算。 |
| withdraw | --chain、--sources、--withdrawals、--name、--minute 与 --out。先按原件复算上一份档案，再签发包含新版本的独立文件。 |
| verify | --chain 与 --sources。逐份重建档案并报告首个不合的字段路径；初版按其封存 minute 重新做保护核验。 |
| compare | --chain、--from 与 --to。列出两个签发版本之间的席位人员和对阵变化。 |
| credits | --chain、--name 与 --division。列出当前已占用席位的来源摘要、记录范围与入围通道；保护席位另带 declaredLane、protectionValid、protectionReasons 和实际采用的两份证明版本/名次/范围。 |
| original | --chain、--sources、--name、--division 与 --seat。按原件摘要及记录字节范围核对席位对应的报名记录，并连同该席位实际采用的证明记录一起逐字节核对（响应含 proofs 数组）。 |
| proof | --chain、--sources、--name、--citation，可选 --kind（qualification 或 ranking）。按凭证编号查回档案实际采用的证明版本，并用清单原件核对其记录字节范围。 |

初版必须等全部组的窗口关闭后签发。各通道按更好的排名、更早的报名分钟、再按编号排序。保护与外卡通道实收人数少于其上限时，剩余名额转给普通通道。尚未填补的普通席位保留空位。对阵位置依编号固定。只有一位参赛者的对阵显示轮空晋级。

名单档案的 sheet 除原有 sources 外，另存 proofSources（每份证明原件的标签、文件头机构/版本、去重状态、整文件 SHA-256 与字节数）和 protections（签发时点 asOf、规则机构名单、全部凭证台账与每位 protected 报名的决定）。每个采用的证明都记下 kind、citation、选手、version、issuer、有效范围、received、rank 以及可查回的 evidence（原件标签、记录字节 from/to 与记录帧 SHA-256）；席位上的有效报名以证明名次覆盖报名 rank，回退者保留报名原件 rank 与 declaredLane。verify 用档案封存的同一 minute 重新核验，因此新增的、在该 minute 之后才收到的撤销版本不会改变旧签发的决定；之后用更新后的清单在更晚 minute 重新 preview 或 issue，即可看到保护席位与候补的变化，而旧 chain 配合最初保存的清单仍可用 trace、credits、original、proof 查回当时采用的证明字节。

递补通知的 JSON 为对象数组，每项包含 division、id、reference 和 minute；整组通知晚于上一份签发，且须在拟签发的分钟前到达。递补先选原通道第一位仍可用的候补，再选普通候补。同一批也要退赛的候补不能在中途上位。无可用人时相应位置空出。新版本保留原有席位号并重新计算受影响对阵。历史档案的摘要是材料核对值，组织方应另行保存最初收到的档案和赛务规则。

指令正常退出码为 0。预览、追溯或 protections 遇到无法签发的报名材料时仍输出诊断并以 2 退出（证明内容层面的冲突或缺失只让对应凭证不能兑现并回退普通通道，不单独改变退出码）。复算发现归档内容与重新办理结果有差异时以 3 退出。参数、文件或签发失败以 1 退出，并将原因写到标准错误。
