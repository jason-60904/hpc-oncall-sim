/* HPC On-Call Sim — 教學文字：每一步為什麼要做／看哪裡（why、look）、按鈕白話說明（desc）、按鈕對應的指令說明（ref）。
 * 與事件邏輯（incidents.js）分開，只放文字。指令說明本身在 guide-cmds.js。 */
(function () {
  'use strict';
  const DEFS = window.HPC_INCIDENTS;
  const W = (why, look) => ({ why, look });   // why：這一步在這個時機為什麼對；look：剛剛的輸出要看哪裡

  // ---------- 按鈕白話說明 desc（只描述它做什麼，不透露對錯） ----------
  const DESC_GPU = {
    dmesg: "看節點 kernel 訊息裡的 Xid（NVIDIA 驅動錯誤碼）", remap: "查這張 GPU 的 HBM row remap 狀態（唯讀）", ecc: "查這張 GPU 的 ECC 錯誤計數（唯讀）",
    reboot: "等節點上的 job 跑完再重開，開機後維持 DOWN", remap2: "重開後再查一次 row remap 狀態（唯讀）", drain: "讓 Slurm 不再派新 job 到這台（不殺正在跑的 job）",
    fieldiag: "NVIDIA 官方硬體診斷，約 15 分鐘", rma: "換上備品 GPU，並向原廠申請換貨", resume: "把節點放回排程，開始接新 job",
  };
  const CEPH_DESC = {
    cephs: "看 Ceph 叢集整體狀態", detail: "列出每一個健康警告的細節", tree: "列出所有 OSD 與所在主機、up/down", meta: "查 osd.13 對應哪台主機、哪顆碟",
    smart: "看硬碟自我檢測的健康結果", journal: "看 osd.13 服務最後幾行 log", restart: "重新啟動 osd.13 的 daemon", verify: "只看健康狀態那一行",
    out: "把 osd.13 標成 out，資料開始搬到其他 OSD（可用 ceph osd in 還原）", safe: "檢查刪掉 osd.13 會不會降低資料安全性（唯讀）",
    destroy: "刪除 osd.13 的金鑰與資料，保留 ID 與 CRUSH 位置給新碟用", purge: "把 osd.13 從 CRUSH 與 auth 永久刪除（帶旗標會跳過安全檢查）",
  };
  Object.assign(DEFS.XID79, { desc: {
    dmesg: "看節點 kernel 訊息裡的 Xid（NVIDIA 驅動錯誤碼）", jprev: "看「上一次開機」的 kernel log（重開機後才有意義）", sel: "讀 BMC 的硬體事件紀錄（斷電也不會消失）",
    aer: "看這次開機 kernel log 裡的 PCIe 錯誤", drain: "讓 Slurm 不再派新 job 到這台（不殺正在跑的 job）", cycle: "透過 BMC 把整台機器斷電再上電（冷開機）",
    verify: "列出節點上的 GPU 與狀態（唯讀）", resume: "把節點放回排程，開始接新 job", rma: "換上備品 GPU，並向原廠申請換貨",
    reset: "用驅動對單張 GPU 做軟體重置", slurmd: "重新啟動節點上的 Slurm daemon" } });
  Object.assign(DEFS.XID94, { desc: DESC_GPU });
  Object.assign(DEFS.XID95, { desc: DESC_GPU });
  Object.assign(DEFS.SLURMD, { desc: { sinfo: "列出被標成 DOWN／DRAIN 的節點與原因", show: "看 Slurm 眼中這個節點的詳細狀態", ping: "測試網路通不通", status: "看節點上 slurmd 服務的狀態與最後的 log", restart: "重新啟動節點上的 slurmd", resume: "把節點放回排程，開始接新 job", cycle: "透過 BMC 把整台機器斷電再上電" } });
  Object.assign(DEFS.CDU, { desc: { redfish: "用 Redfish API 讀 CDU 泵浦 2 的狀態", sdr: "讀一台 GPU 節點的溫度感測器", pl500: "把所有 GPU 的功耗上限降到 500W", pump: "請廠務切換泵浦", pl700: "把所有 GPU 的功耗上限調回 700W", cdurestart: "從面板重開整台 CDU", scancelall: "取消 gpu partition 上所有執行中的 job" } });
  Object.assign(DEFS.CEPH_DAEMON, { desc: CEPH_DESC });
  Object.assign(DEFS.CEPH_DISK, { desc: CEPH_DESC });
  Object.assign(DEFS.HUNG, { desc: { squeue: "看這個 job 的狀態與節點", util: "看節點上每張 GPU 的使用率與記憶體", log: "看 job 輸出檔最後幾行", showjob: "看這個 job 的詳細設定", requeue: "把 job 放回佇列重新排隊", nodechk: "看節點 kernel 訊息裡的 GPU／網卡錯誤", scancel: "取消這個 job", scanceluser: "取消這個使用者的所有 job", down: "把節點設成 DOWN" } });
  Object.assign(DEFS.IB, { desc: { ibstat: "看這張 IB 網卡的連線狀態", drain: "讓 Slurm 不再派新 job 到這台（不殺正在跑的 job）", reseat: "請現場重新插拔光纖模組", verify: "只看 IB 連線狀態與速率", resume: "把節點放回排程，開始接新 job", openibd: "重新啟動 IB 驅動堆疊", perf: "讀 IB 埠的錯誤計數器" } });
  Object.assign(DEFS.POWER, { desc: { dcmi: "讀節點目前的實際耗電", pl500: "把所有 GPU 的功耗上限降到 500W", poweroff: "透過 BMC 把 gpu01 斷電", ctld: "重新啟動 Slurm 控制器", sinfo: "列出每個節點的狀態" } });

  // ---------- 答對時的完整理由 why／look（標準流程的每一步） ----------
  // XID 79
  DEFS.XID79.why = inc => ({
    dmesg: W("Xid 79 是 GPU 掉出 PCIe 匯流排的錯誤碼。先確認節點上真的是它，後面「冷開機、復發就 RMA」的判斷都靠這個。這也是留給事後查根因的證據：冷開機後 dmesg 就清空了。",
      "找 NVRM: Xid (PCI:…): 79 與 GPU has fallen off the bus；括號裡的 PCI 位址就是掉下去的那張卡。"),
    drain: W("Xid 79 的節點會變成「黑洞」：Slurm 一直把新 job 派上去又立刻失敗。DRAIN 讓 Slurm 不再派新 job，但不會殺掉正在跑的 job，所以它是止血動作，隨時可以先做，不必等診斷。",
      "指令成功沒有輸出；看左邊節點格子變成 DRNG（還有 job 在跑）或 DRAIN，Reason 是你寫的原因。"),
    cycle: W("GPU 已經掉出匯流排，驅動連 handle 都拿不到，nvidia-smi -r 這類軟體重置沒有用，要讓整台機器斷電再上電（冷開機），GPU 才會被 PCIe 重新列舉。要在 DRAIN 之後才做，才不會把還在派的 job 一起弄掛。",
      "輸出 Chassis Power Control: Cycle 表示 BMC 收到了；節點格子會顯示 REBOOT，約 10 分鐘後開機完成。"),
    verify: W("開機完成後要確認 GPU 真的回來，才能放回排程；沒驗證就放行，壞的卡會讓新 job 一上去又失敗。",
      "數表格裡有沒有 GPU 0～7 共 8 張 H200；如果出現 Unable to determine the device handle，表示卡還是掉的。驗證通過後也要留意 dmesg 會不會又出現 Xid 79（復發）。"),
    resume: W("已經確認 8 張卡都回來、也沒有復發，這時才把節點放回排程。這一步一定放最後：太早放行，節點又會變回黑洞。",
      "指令沒有輸出；看節點格子從 DRAIN 變回 ALLOC／IDLE，事件消失就是結案。"),
    rma: W("開機後又掉卡，代表 power cycle 只是暫時恢復，GPU 或它的載板、riser 很可能真的有硬體問題；NVIDIA 對 Xid 79 的建議本來就是聯絡原廠。這時保持 DRAIN，換上備品並開 RMA。",
      "看輸出的備品庫存與 RMA case 編號；右上「備品」欄位會減 1。沒有備品時節點維持 DRAIN 等原廠寄件。"),
  });
  // XID 94 / 95 共用的步驟
  const ecc = (v, fail) => ({
    dmesg: v === 94
      ? W("Xid 94 是 contained ECC：錯誤被隔離，只有用到那塊記憶體的 job 失敗，節點不是黑洞，所以不必急著 DRAIN。先確認是 94 而不是 95（95 影響整張卡），兩者的急迫度完全不同。",
        "找 Xid … 94 … Contained: SM；旁邊的 Xid 63 … marked for remapping, reset gpu to activate 表示壞 row 已排程替換，要 reset GPU 才會生效。")
      : W("Xid 95 是 uncontained ECC：錯誤沒被隔離，整張 GPU 上所有程式都受影響，比 94 嚴重，這張卡不能再讓新 job 上去。先確認編號，才知道接下來是 reset 還是 RMA。",
        "找 Xid … 95 … Uncontained: FBHUB；RST: Yes 表示驅動要求 reset GPU 才能恢復。"),
    remap: W("ROW_REMAPPER 是「重開就好」還是「要換卡」的分水嶺：Failure 為 No 代表備用 row 還夠，reset 後壞 row 會被換掉；Yes 代表備用 row 用完，reset 救不回來。" + (fail ? "這次已經是 Failure: Yes。" : ""),
      "看 Remapping Failure Occurred 與 Pending：Failure: No、Pending: Yes＝重開讓 remap 生效即可；Failure: Yes＝不能放回去，走 Field Diagnostic → RMA。Bank 直方圖裡 None 不是 0 也是警訊。"),
    reboot: W("要 reset GPU 讓 row remap 生效，HGX 機型通常等於重開整台。scontrol reboot ASAP 會先 DRAIN、等節點上的 job 跑完才重開，不會殺 job；nextstate=DOWN 讓它開機後先不放行，驗證完再 RESUME。",
      "指令沒有輸出；看節點格子出現 🔄 與 DRNG（Reason: Reboot ASAP）。節點上有 job 時，請按「等待」讓 job 跑完才會真的重開。"),
    remap2: W("重開後要再查一次，確認壞 row 真的被換掉了，才證明 reset 成功；沒確認就放行，GPU 沒修好新 job 又會掛。",
      "看 Pending : No、Remapping Failure Occurred : No。如果還是 Pending: Yes，表示還沒重開或 reset 沒成功。按鈕變虛線（尚未生效）時，請按「等待」再查。"),
    resume: W("驗證通過了。nextstate=DOWN 的節點開機後不會自動接 job，要手動 RESUME 才放回排程。",
      "指令沒有輸出；看節點格子從 DOWN 變回 ALLOC／IDLE，事件消失。"),
    drain: W("Failure: Yes 的卡已經壞了，不能再接 job。先 DRAIN 讓它不被排程，等換卡完成才放回去。",
      "看節點格子變 DRAIN／DRNG；之後不要 RESUME。"),
    fieldiag: W("NVIDIA 的 RMA 準則是 row-remapping failure 要經過 Field Diagnostic 驗證，沒驗證就開 RMA 原廠可能退件。這項診斷要約 15 分鐘，值得先做。",
      "看 Row-remapping failure flag ... SET 與 Result: FAIL，代表符合 RMA 條件；PASS 代表沒有 failure，不符合。"),
    rma: W("failure flag 已經設起、而且經過 Field Diagnostic 驗證，這時才換上備品並開 RMA（附上 nvidia-bug-report.log.gz）。",
      "看備品庫存：有備品就領出 1 張換卡；沒有的話節點維持 DRAIN 等原廠寄件，右上「備品」欄位會減 1。"),
  });
  DEFS.XID94.why = inc => ecc(94, false);
  DEFS.XID95.why = inc => ecc(95, !!inc.flags.fail);

  // Slurmd
  DEFS.SLURMD.why = {
    status: W("Not responding 不一定是機器掛了。你能 ssh 進去，代表機器是活的，問題在 slurmd。先看它為什麼死，才知道重啟之後會不會又被殺。",
      "看 Active: failed (Result: oom-kill) 與下方 journal 的 killed by the OOM killer：是記憶體不足被系統殺掉，不是硬體問題。"),
    restart: W("已經確認機器活著、slurmd 是被 OOM killer 殺掉，只要把 slurmd 重啟，讓它重新向 slurmctld 註冊，不需要斷電重開。",
      "指令沒有輸出就是成功；真正的確認是下一步 scontrol show node。"),
    show: W("重啟之後要確認 slurmd 真的重新註冊了，再放行比較安全，否則節點幾十秒後又會掉回 DOWN。",
      "看 State=DOWN 後面有沒有 +NOT_RESPONDING：沒有了代表 slurmd 已註冊。Slurm 預設 ReturnToService=0，所以仍是 DOWN，要手動 RESUME。"),
    resume: W("ReturnToService=0 時，節點重新註冊後仍停在 DOWN，要手動 RESUME 才會再接 job。這是最後一步。",
      "指令沒有輸出；看節點格子從 DOWN 變回 IDLE／ALLOC，事件消失。"),
  };
  // CDU
  DEFS.CDU.why = {
    redfish: W("冷卻故障是所有事件裡最優先的，要先確認是哪一顆泵浦壞，才知道要切備援還是找廠務。",
      "看 Status.Health 是 Critical、PumpSpeedPercent 的 Reading／SpeedRPM 是 0（泵浦 2 沒有在轉）。備援泵的狀態會是 StandbySpare。"),
    pl500: W("供水溫度會持續上升，升到熱保護上限整個機房就關機。nvidia-smi -pl 500 立刻降低每張 GPU 的功耗上限、減少熱負載，job 還能繼續跑，只是稍慢。這是止血，可以不等診斷先做。",
      "每台節點會印 Power limit … was set to 500.00 W from 700.00 W；接著看 CDU 面板的供水溫度，升溫會變慢；電力面板的 GPU power limit 變 500 W。"),
    pump: W("降載只是拖時間，真正修好要請廠務切到 N+1 備援泵並更換故障的泵。",
      "看輸出的「二次側流量回升 55 → 118 LPM」；CDU 面板的流量、Pump 狀態恢復，供水溫度開始回落。"),
    pl700: W("冷卻已經恢復、流量與溫度回穩，這時才把功耗上限調回 700W 讓 job 全速跑。太早調回去，熱負載會立刻回升，溫度再往上衝。",
      "看輸出 was set to 700.00 W，並確認供水溫度沒有再往上走。"),
  };
  // Ceph
  const cephCommon = {
    detail: W("OSD down 要先知道是哪一顆、在哪台主機，才能 ssh 過去查。health detail 比 ceph -s 多列出具體的 OSD 與受影響的 PG。",
      "看 OSD_DOWN 下面的 osd.13 (…host=ceph-node3) is down，以及 PG_DEGRADED 的受影響 PG 數量。"),
  };
  DEFS.CEPH_DAEMON.why = Object.assign({
    smart: W("OSD down 有兩種完全不同的原因：daemon 掛了，或硬碟壞了，處置不一樣。看 SMART 才知道是哪一種。",
      "看 SMART overall-health self-assessment test result: PASSED：硬碟沒壞，問題在 daemon（再對照 journal 的 OOM 紀錄）。"),
    restart: W("硬碟是健康的，OSD 只是被 OOM 殺掉，重啟 daemon 讓它回到叢集就好，不需要搬資料或換碟。",
      "指令沒有輸出就是成功；用下一步 ceph -s 確認。OSD 回來後 Ceph 會自動 recovery。"),
    verify: W("重啟 OSD 只是動作，要看叢集真的回到 HEALTH_OK，才算修好；如果 OSD 又掉下去，代表不是單純 daemon 的問題，要重新評估。",
      "看 health: HEALTH_OK；如果還是 HEALTH_WARN，表示 OSD 還沒回來或還在 recovery。"),
  }, cephCommon);
  DEFS.CEPH_DISK.why = Object.assign({
    smart: W("OSD down 有兩種完全不同的原因：daemon 掛了，或硬碟壞了。這次要看出是硬碟壞，因為重啟壞碟的 OSD 只會讓它反覆 flapping。",
      "看到 test result: FAILED! 與 NVM subsystem reliability has been degraded：硬碟本身在退化。"),
    out: W("硬碟壞了，先 out 讓 Ceph 把這顆 OSD 上的資料搬（backfill）到其他 OSD，維持副本數。out 可以還原（ceph osd in），所以風險低。",
      "看輸出 marked out osd.13；接著 ceph -s 會顯示資料在搬。"),
    safe: W("資料還沒搬完就刪除，會讓還在 degraded 的 PG 失去最後一份副本。safe-to-destroy 就是這道安全檢查，通過才能 destroy。",
      "Error EBUSY … N pgs currently mapped 表示還沒搬完，PG 數會慢慢減少，按「等待」再查；看到 are safe to destroy without reducing data durability 才算通過。"),
    destroy: W("通過安全檢查後才 destroy：它會刪掉 OSD 的金鑰與資料，但保留 OSD ID 與 CRUSH 位置，換新碟後可以用同一個 ID 重建（purge 則會永久移除）。",
      "看輸出 destroyed osd.13；備品 NVMe 會減 1，稍後遊戲會模擬換碟與重建完成。"),
  }, cephCommon);
  // HUNG
  DEFS.HUNG.why = {
    util: W("job 狀態是 RUNNING 不代表它真的在算。GPU 使用率 0% 但記憶體還被佔著，是 hang 的典型特徵。",
      "看 utilization.gpu [%] 全部是 0 %，但 memory.used 卻有十幾萬 MiB。"),
    log: W("要看 job 自己的輸出才知道卡在哪，才能分辨是 NCCL collective 卡死，還是其他問題。",
      "找 Watchdog caught collective operation timeout 與 Timeout(ms)=1800000（NCCL watchdog 預設 30 分鐘）；最後一行 ckpt saved: step_18000 表示有 checkpoint 可以續跑。"),
    requeue: W("這個 job 的 Requeue=1，用 scontrol requeue 讓 Slurm 把它放回佇列重新排隊，不影響其他 job 或節點。會不會從 checkpoint 續跑，要看使用者的腳本。",
      "指令沒有輸出；看 Slurm 面板：這個 job 離開 running，出現在 pending。"),
  };
  // IB
  DEFS.IB.why = {
    ibstat: W("IB 抖動要先分清楚是實體層還是軟體問題，處置完全不同：實體層要現場動線材，軟體層才是重啟驅動。先看 ibstat，才不會白白重啟驅動堆疊。",
      "看 State: Down 與 Physical state: Polling：實體層沒建立連線（線材、光模組、端面髒污），重啟軟體沒用；正常是 State: Active、Physical state: LinkUp、Rate: 400。"),
    drain: W("鏈路抖動的節點會讓 multi-node job 一個接一個 NCCL 失敗。先 DRAIN 不再派新 job，再去動實體線路，才不會一拔線就把剛派上去的 job 弄掛。",
      "看節點格子變 DRAIN／DRNG；有 job 在跑時是 DRNG。"),
    reseat: W("實體層的問題只能到現場處理：重新插拔並清潔 OSFP 光模組與光纖端面。要在 DRAIN 之後做，拔線時才不會還有 job 在跑。",
      "看輸出的現場回報：插拔完成、端面已清潔。有沒有真的好，要靠下一步驗證。"),
    verify: W("動完實體線路要先確認鏈路真的恢復，再放行；沒確認就 RESUME，新的 multi-node job 一上去又會 NCCL timeout。",
      "看 State: Active、Physical state: LinkUp、Rate: 400；如果還是 Down／Polling，表示還沒修好。"),
    resume: W("鏈路確認恢復了，把節點放回排程。放行放最後，太早放行新的 multi-node job 又會 NCCL timeout。",
      "指令沒有輸出；看節點格子從 DRAIN 變回 ALLOC／IDLE，事件消失。"),
  };
  // POWER
  DEFS.POWER.why = {
    dcmi: W("UPS 維護、機櫃電力上限降低時，要先量實際耗電，才知道超標多少、要降多少。",
      "看 Instantaneous power reading（目前瓦數）與 Maximum during sampling period；這是單台節點的讀數，要跟機櫃上限一起比。"),
    pl500: W("最快又不犧牲 job 的做法，是降低 GPU 功耗上限：整體用電降到上限以下，斷路器就不會跳脫，job 只是稍慢。維護結束後遊戲會自動恢復。",
      "看輸出 was set to 500.00 W；右側電力面板的用電 kW 要降到上限（110 kW）以下。"),
  };

  // ---------- 按鈕 → 指令說明（對應 guide-cmds.js 的 id） ----------
  const REF_ECC = { dmesg: "dmesg-xid", remap: "remap", ecc: "ecc", reboot: "reboot-asap", remap2: "remap", drain: "drain", fieldiag: "fieldiag", rma: "rma", resume: "resume" };
  const REF_CEPH = { cephs: "ceph-s", detail: "ceph-detail", tree: "ceph-tree", meta: "ceph-meta", smart: "smartctl", journal: "ceph-journal", restart: "ceph-restart-osd", verify: "ceph-s", out: "ceph-out", safe: "safe-to-destroy", destroy: "ceph-destroy", purge: "ceph-purge" };
  const REF = {
    XID79: { dmesg: "dmesg-xid", jprev: "journal-prev", sel: "sel", aer: "journal-aer", drain: "drain", cycle: "power-cycle", verify: "nvidia-smi", resume: "resume", rma: "rma", reset: "gpu-reset", slurmd: "restart-slurmd" },
    XID94: REF_ECC, XID95: REF_ECC,
    SLURMD: { sinfo: "sinfo-r", show: "scontrol-show", ping: "ping", status: "slurmd-status", restart: "restart-slurmd", resume: "resume", cycle: "power-cycle" },
    CDU: { redfish: "redfish", sdr: "sdr-temp", pl500: "pl500", pump: "cdu-pump", pl700: "pl700", cdurestart: "cdu-restart", scancelall: "scancel-all" },
    CEPH_DAEMON: REF_CEPH, CEPH_DISK: REF_CEPH,
    HUNG: { squeue: "squeue", util: "gpu-util", log: "job-log", showjob: "show-job", requeue: "requeue", nodechk: "node-dmesg", scancel: "scancel-job", scanceluser: "scancel-user", down: "node-down" },
    IB: { ibstat: "ibstat", drain: "drain", reseat: "ib-reseat", verify: "ib-verify", resume: "resume", openibd: "restart-openibd", perf: "perfquery" },
    POWER: { dcmi: "dcmi", pl500: "pl500", poweroff: "power-off", ctld: "restart-ctld", sinfo: "sinfo-n" },
  };
  window.HPC_GUIDE = { ref: REF };
})();
