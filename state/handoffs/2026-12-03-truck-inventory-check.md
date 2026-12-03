# 灌装、销售取消车上清单前置校验

12 月 3 日依用户最终要求，仅发布支付宝正式空间 env-00jxuffegf2n 的 crm-filling 和 crm-sale。后台修复提交为 d47ca64。车辆函数、PDA、网页及数据库结构均沿用原版。

逐函数从生产备份组装候选，上传前再核对线上基线，上传后回读 crm-filling 全部 27 个文件及 crm-sale 全部 29 个文件。每个函数只改 vehicleCargoPilotLocal.js。84 项回归通过。以实际 10 号瓶及冀A38U7G 的空瓶登记，用回读的两份代码对正式数据只读核验，灌装和销售校验均通过，核验未造单。63.0 kg 的正式复秤仍由现场保存。

原版文件和逐文件哈希在主工作区 outputs/trust-audit/2026-12-03-cargo-pause 下的 before、guards-release.json，实数核验在 bottle10-check.json。回退时核对已发布文件后再恢复对应函数，保留期间已发生的销售、灌装和车辆流水。
