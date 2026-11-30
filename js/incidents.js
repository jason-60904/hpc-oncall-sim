/* HPC On-Call Sim — 事件（incident）定義
 * 每個事件 = 觸發效果 + 一組可選動作（真實指令）+ 正確解法 + 繁中解說。
 * 動作 kind：
 *   diag   唯讀診斷，隨時可做；若在 solution 中，做過即記為完成
 *   verify 唯讀驗證；需 needs 都完成才算數，否則只顯示「尚未恢復」的輸出（不扣分）
 *   act    會改變系統；needs 未完成就做 → 套用 early 懲罰（或通用懲罰）
 *   info   無害的參考指令，只花時間
 *   bad    錯誤／破壞性操作 → 懲罰（可能升級事件）
 *   alt    能解決但代價高的做法（結案但扣分）
 */
(function () {
  'use strict';
  const BUS = ['18', '2A', '3A', '5D', '9A', 'AB', 'BA', 'DB'];
  const DRIVER = '550.127.08', CUDA = '12.4';
  const busId = i => `00000000:${BUS[i]}:00.0`;
  const pciShort = i => `0000:${BUS[i].toLowerCase()}:00`;

  function smiHeader(G) {
    return `==============NVSMI LOG==============\n\nTimestamp                                 : ${G.fmtCtime(G.now())}\nDriver Version                            : ${DRIVER}\nCUDA Version                              : ${CUDA}\n\nAttached GPUs                             : 8\n`;
  }
  function rowRemap(G, gi, o) {
    return smiHeader(G) + `GPU ${busId(gi)}\n    Remapped Rows\n        Correctable Error                 : 0\n        Uncorrectable Error               : ${o.unc}\n        Pending                           : ${o.pending ? 'Yes' : 'No'}\n        Remapping Failure Occurred        : ${o.fail ? 'Yes' : 'No'}\n        Bank Remap Availability Histogram\n            Max                           : ${o.fail ? 2551 : 2559} bank(s)\n            High                          : ${o.fail ? 9 : 1} bank(s)\n            Partial                       : 0 bank(s)\n            Low                           : 0 bank(s)\n            None                          : 0 bank(s)\n`;
  }
  function eccOut(G, gi, unc, corr) {
    return smiHeader(G) + `GPU ${busId(gi)}\n    ECC Mode\n        Current                           : Enabled\n        Pending                           : Enabled\n    ECC Errors\n        Volatile\n            SRAM Correctable              : 0\n            SRAM Uncorrectable Parity     : 0\n            SRAM Uncorrectable SEC-DED    : 0\n            DRAM Correctable              : ${corr}\n            DRAM Uncorrectable            : ${unc}\n        Aggregate\n            SRAM Correctable              : 0\n            SRAM Uncorrectable Parity     : 0\n            SRAM Uncorrectable SEC-DED    : 0\n            DRAM Correctable              : ${corr + 11}\n            DRAM Uncorrectable            : ${unc}\n            SRAM Threshold Exceeded       : No\n`;
  }
  // 精簡版 nvidia-smi 表格
  function smiTable(G, o) {
    const pad = (s, n) => (String(s) + ' '.repeat(n)).slice(0, n);
    let s = `${G.fmtCtime(G.now())}\n+-----------------------------------------------------------------------------------------+\n| NVIDIA-SMI ${DRIVER}             Driver Version: ${DRIVER}     CUDA Version: ${CUDA}     |\n|-----------------------------------------+------------------------+----------------------+\n| GPU  Name                 Persistence-M | Bus-Id          Disp.A | Volatile Uncorr. ECC |\n| Fan  Temp   Perf          Pwr:Usage/Cap |           Memory-Usage | GPU-Util  Compute M. |\n|=========================================+========================+======================|\n`;
    for (let i = 0; i < 8; i++) {
      const t = 30 + ((i * 7) % 5), w = 72 + i * 3;
      s += `| ${i}  NVIDIA H200                    On  |   ${busId(i)} Off |                    0 |\n| N/A   ${t}C    P0            ${w}W /  ${o.pl || 700}W |       0MiB / 143771MiB |      0%      Default |\n+-----------------------------------------+------------------------+----------------------+\n`;
    }
    s += `\n+-----------------------------------------------------------------------------------------+\n| Processes:                                                                              |\n|  GPU   GI   CI        PID   Type   Process name                              GPU Memory |\n|=========================================================================================|\n|  No running processes found                                                             |\n+-----------------------------------------------------------------------------------------+`;
    return pad('', 0) + s;
  }
  const NOOUT = '';   // scontrol update / reboot 成功時沒有輸出
  function scontrolNode(G, n, state, reason) {
    return `NodeName=${n} Arch=x86_64 CoresPerSocket=56\n   CPUAlloc=0 CPUEfctv=224 CPUTot=224 CPULoad=0.03\n   AvailableFeatures=h200,ib\n   ActiveFeatures=h200,ib\n   Gres=gpu:h200:8\n   NodeAddr=${n} NodeHostName=${n} Version=23.11.10\n   OS=Linux 5.15.0-125-generic #135-Ubuntu SMP\n   RealMemory=2063000 AllocMem=0 FreeMem=N/A Sockets=2 Boards=1\n   State=${state} ThreadsPerCore=2 TmpDisk=0 Weight=1 Owner=N/A MCS_label=N/A\n   Partitions=gpu\n   BootTime=2026-11-12T09:14:33 SlurmdStartTime=2026-11-12T09:15:02\n   CfgTRES=cpu=224,mem=2063000M,billing=224,gres/gpu=8\n   AllocTRES=\n   CurrentWatts=0 AveWatts=0\n` + (reason ? `   Reason=${reason}\n` : '');
  }

  // ---------- 通用：GPU XID 類事件的動作選單（94/95 共用同一選單，逼玩家先診斷） ----------
  function eccMenu(G, inc, variant) {
    const n = inc.node, gi = inc.gpu;
    const d = G.fmtDmesg(inc.at);
    const remapState = variant === 94 ? { unc: 1, pending: !inc.flags.rebooted, fail: false } : { unc: 9, pending: false, fail: true };
    const lines = variant === 94
      ? `[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 94, pid=2214871, name=python3, Contained: SM (0x1). RST: No, D-RST: No\n[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 63, pid='<unknown>', name=<unknown>, Row Remapper: New row (0x00000000071c4e20) marked for remapping, reset gpu to activate.`
      : `[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 95, pid=2214871, name=python3, Uncontained: FBHUB. RST: Yes, D-RST: No\n[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 95, pid=2214871, name=python3, Uncontained: FBHUB. RST: Yes, D-RST: No`;
    return [
      { id: 'dmesg', cmd: `ssh ${n} dmesg -T | grep -i xid`, kind: 'diag', out: () => lines },
      { id: 'remap', cmd: `ssh ${n} nvidia-smi -q -d ROW_REMAPPER -i ${gi}`, kind: 'diag', out: () => rowRemap(G, gi, remapState) },
      { id: 'ecc', cmd: `ssh ${n} nvidia-smi -q -d ECC -i ${gi}`, kind: 'info', out: () => eccOut(G, gi, variant === 94 ? 1 : 9, variant === 94 ? 0 : 3) },
      {
        id: 'reboot', cmd: `scontrol reboot ASAP nextstate=RESUME reason="XID${variant} row remap" ${n}`,
        kind: variant === 94 ? 'act' : 'bad', needs: ['dmesg', 'remap'], out: () => NOOUT,
        onDo: () => { inc.flags.rebooted = true; G.rebootNode(n, 2, true); },
        penalty: variant === 95 ? { sla: 1.5, score: 250, msg: `${n} 重開後 GPU ${gi} 立刻又噴 XID 95：Remapping Failure Occurred = Yes 代表 row remap 用盡，重開不會好，反而讓新 job 再掛一次。`, effect: () => { G.rebootNode(n, 2, true); inc.flags.refault = true; } } : null,
      },
      {
        id: 'drain', cmd: `scontrol update NodeName=${n} State=DRAIN Reason="XID${variant} GPU${gi} ECC"`,
        kind: variant === 94 ? 'info' : 'act', needs: ['dmesg', 'remap'], out: () => NOOUT,
        onDo: () => G.drainNode(n, `XID${variant} GPU${gi} ECC`),
      },
      {
        id: 'rma', cmd: `📦 換上備品 H200 並對 ${n} GPU${gi} 開 vendor RMA`, kind: variant === 95 ? 'act' : 'bad', needs: ['dmesg', 'remap', 'drain'], out: () => G.S.spares.gpu > 0 ? `備品庫存 H200 SXM x${G.S.spares.gpu} → 領出 1 張，現場工程師換卡中（約 15 分鐘）。\nRMA case #NV-${100000 + inc.id * 37} 已建立，附上 nvidia-bug-report.log.gz` : `備品庫存 H200 SXM x0 → 無備品可換。\nRMA case #NV-${100000 + inc.id * 37} 已建立，${n} 維持 DRAIN 等待原廠寄件（約 2 小時）。`,
        onDo: () => G.rmaNode(n),
        penalty: variant === 94 ? { sla: 0.5, score: 300, msg: `XID 94 是「已被隔離」的 ECC 錯誤，而且 Remapping Failure = No、還有可用 bank：重開讓 row remap 生效即可。你用掉了一張寶貴的備品 GPU。`, effect: () => { if (G.S.spares.gpu > 0) G.S.spares.gpu--; } } : null,
      },
    ];
  }

  const DEFS = {
    // ------------------------------------------------------------------ XID 79
    XID79: {
      title: n => `GPU XID 79 — ${n} 有一張 GPU 從 PCIe 匯流排上消失`,
      sev: 'crit', impact: 0.14, needsNode: true, weight: 3,
      onset(G, inc) { inc.gpu = G.int(0, 7); G.faultNode(inc.node, inc, 'gpu'); },
      menu(G, inc) {
        const n = inc.node, gi = inc.gpu, d = G.fmtDmesg(inc.at);
        return [
          { id: 'dmesg', cmd: `ssh ${n} dmesg -T | grep -i xid`, kind: 'diag', out: () => `[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 79, pid='<unknown>', name=<unknown>, GPU has fallen off the bus.` },
          { id: 'drain', cmd: `scontrol update NodeName=${n} State=DRAIN Reason="XID79 GPU${gi} off bus"`, kind: 'act', needs: ['dmesg'], out: () => NOOUT, onDo: () => G.drainNode(n, `XID79 GPU${gi} off bus`) },
          {
            id: 'cycle', cmd: `ipmitool -I lanplus -H ${n}-bmc -U admin -E chassis power cycle`, kind: 'act', needs: ['drain'], cost: 2, out: () => 'Chassis Power Control: Cycle',
            onDo: () => { inc.flags.cycled = true; G.rebootNode(n, 0, false); },
            early: { sla: 1.2, score: 200, msg: `沒先 drain 就斷電重開：Slurm 還在把 job 派到 ${n}，重開後這些 job 全掛，節點被標成 DOWN（Node unexpectedly rebooted）。`, effect: () => G.failJobsOn(n, 'node power cycled') },
          },
          { id: 'verify', cmd: `ssh ${n} nvidia-smi`, kind: 'verify', needs: ['cycle'], out: () => smiTable(G, { pl: G.S.power.pl }), outBad: () => `Unable to determine the device handle for GPU${pciShort(gi)}.0: Unknown Error` },
          {
            id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'act', needs: ['verify'], out: () => NOOUT, onDo: () => G.resumeNode(n),
            early: { sla: 1, score: 150, msg: `GPU 還沒確認回來就 RESUME：Slurm 立刻把 job 派上去，CUDA 初始化失敗，job 直接掛掉。`, effect: () => { G.resumeNode(n, true); } },
          },
          { id: 'reset', cmd: `ssh ${n} nvidia-smi -r -i ${gi}`, kind: 'bad', out: () => `Unable to determine the device handle for GPU${pciShort(gi)}.0: Unknown Error`, penalty: { sla: 0.3, score: 80, msg: `GPU 已經「掉出匯流排」，驅動連 handle 都拿不到，nvidia-smi -r 不可能成功，只是浪費時間。` } },
          { id: 'slurmd', cmd: `ssh ${n} systemctl restart slurmd`, kind: 'bad', out: () => NOOUT, penalty: { sla: 0.3, score: 80, msg: `slurmd 沒問題，問題在硬體（PCIe 鏈路）。重啟 slurmd 對 XID 79 毫無幫助。` } },
        ];
      },
      solution: ['dmesg', 'drain', 'cycle', 'verify', 'resume'],
      explain: 'XID 79 = GPU has fallen off the bus：GPU 從 PCIe 上消失（常見原因：過熱、供電、PCIe/riser 接觸、硬體故障）。驅動已經無法和它溝通，nvidia-smi -r 這類軟體重置無效。正確流程：先用 dmesg 確認 XID → 立刻 DRAIN 避免 Slurm 繼續派 job 進來 → 透過 BMC 冷開機（power cycle，不只是 reboot）→ nvidia-smi 確認 8 張卡都回來 → RESUME。同一張卡反覆出現 XID 79 就該開 RMA。',
    },
    // ------------------------------------------------------------------ XID 94
    XID94: {
      title: n => `GPU ECC 錯誤 — ${n} 回報 uncorrectable ECC，job 被終止`,
      sev: 'warn', impact: 0.1, needsNode: true, weight: 3,
      onset(G, inc) { inc.gpu = G.int(0, 7); G.faultNode(inc.node, inc, 'gpu'); },
      menu: (G, inc) => eccMenu(G, inc, 94),
      solution: ['dmesg', 'remap', 'reboot'],
      explain: 'XID 94 = Contained ECC error：Hopper（H100/H200）把 HBM 不可更正錯誤分成「已隔離 contained（94）」與「未隔離 uncontained（95）」。94 只影響當時用到那塊記憶體的程式；ROW_REMAPPER 顯示 Pending: Yes、Remapping Failure: No，代表壞的 row 已排程替換，只要重置 GPU（在 NVSwitch 系統上就是重開節點）就會生效。scontrol reboot ASAP nextstate=RESUME 會讓 Slurm 自動 drain → 等 job 結束 → 重開 → 恢復，一個指令完成。（較舊的 GPU 用 XID 48 回報 double-bit ECC。）',
    },
    // ------------------------------------------------------------------ XID 95
    XID95: {
      title: n => `GPU ECC 錯誤 — ${n} 回報 uncorrectable ECC，job 被終止`,
      sev: 'crit', impact: 0.14, needsNode: true, weight: 2,
      onset(G, inc) { inc.gpu = G.int(0, 7); G.faultNode(inc.node, inc, 'gpu'); },
      menu: (G, inc) => eccMenu(G, inc, 95),
      solution: ['dmesg', 'remap', 'drain', 'rma'],
      explain: 'XID 95 = Uncontained ECC error：錯誤沒能被隔離，整張 GPU 上的所有程式都受影響。關鍵在 ROW_REMAPPER：Remapping Failure Occurred = Yes 表示 HBM 的備用 row 已經用完／替換失敗，這張卡在硬體上已經不可靠——重開只會讓下一個 job 再掛一次。正確做法：DRAIN 節點 → 換備品 GPU 並開 RMA（附 nvidia-bug-report.log）。沒有備品時節點只能維持 DRAIN 等原廠，所以備品數量是重要資源。',
    },
    // ------------------------------------------------------------------ slurmd 掛掉
    SLURMD: {
      title: n => `節點 ${n} Not responding（Slurm 標為 DOWN）`,
      sev: 'warn', impact: 0.09, needsNode: true, weight: 3,
      onset(G, inc) { G.failJobsOn(inc.node, 'node not responding'); const nd = G.node(inc.node); nd.down = true; nd.reason = 'Not responding'; nd.fault = inc.id; nd.faultKind = 'slurmd'; },
      menu(G, inc) {
        const n = inc.node, iso = G.fmtIso(inc.at), at = G.fmtSys(inc.at);
        return [
          { id: 'sinfo', cmd: 'sinfo -R', kind: 'info', out: () => `REASON               USER      TIMESTAMP           NODELIST\nNot responding       slurm     ${iso} ${n}` + G.otherReasons(n) },
          { id: 'show', cmd: `scontrol show node ${n}`, kind: 'info', out: () => scontrolNode(G, n, 'DOWN+NOT_RESPONDING', `Not responding [slurm@${iso}]`) },
          { id: 'ping', cmd: `ping -c 3 ${n}`, kind: 'diag', out: () => `PING ${n} (10.10.1.${parseInt(n.slice(3))}) 56(84) bytes of data.\n64 bytes from ${n} (10.10.1.${parseInt(n.slice(3))}): icmp_seq=1 ttl=64 time=0.112 ms\n64 bytes from ${n} (10.10.1.${parseInt(n.slice(3))}): icmp_seq=2 ttl=64 time=0.098 ms\n64 bytes from ${n} (10.10.1.${parseInt(n.slice(3))}): icmp_seq=3 ttl=64 time=0.101 ms\n\n--- ${n} ping statistics ---\n3 packets transmitted, 3 received, 0% packet loss, time 2031ms\nrtt min/avg/max/mdev = 0.098/0.103/0.112/0.006 ms` },
          { id: 'status', cmd: `ssh ${n} systemctl status slurmd`, kind: 'diag', out: () => `× slurmd.service - Slurm node daemon\n     Loaded: loaded (/lib/systemd/system/slurmd.service; enabled; vendor preset: enabled)\n     Active: failed (Result: oom-kill) since ${at}; ${Math.max(1, (G.S.tick - inc.at) * 5)}min ago\n    Process: 2211 ExecStart=/usr/sbin/slurmd -D -s $SLURMD_OPTIONS (code=killed, signal=KILL)\n   Main PID: 2211 (code=killed, signal=KILL)\n        CPU: 41.233s\n\n${G.fmtJournal(inc.at)} ${n} systemd[1]: slurmd.service: A process of this unit has been killed by the OOM killer.\n${G.fmtJournal(inc.at)} ${n} systemd[1]: slurmd.service: Failed with result 'oom-kill'.` },
          { id: 'restart', cmd: `ssh ${n} systemctl restart slurmd`, kind: 'act', needs: ['status'], out: () => NOOUT, onDo: () => { inc.flags.restarted = true; } },
          {
            id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'act', needs: ['restart'], out: () => NOOUT,
            onDo: () => { const nd = G.node(n); nd.down = false; nd.reason = ''; nd.fault = null; nd.faultKind = null; },
            early: { sla: 0.4, score: 80, msg: `slurmd 還沒起來就 RESUME：slurmctld 聯絡不到節點，幾十秒後又變回 DOWN+NOT_RESPONDING。先看 systemctl status、重啟 slurmd。` },
          },
          { id: 'cycle', cmd: `ipmitool -I lanplus -H ${n}-bmc -U admin -E chassis power cycle`, kind: 'bad', cost: 2, out: () => 'Chassis Power Control: Cycle', penalty: { sla: 0.6, score: 120, msg: `ping 得到、OS 活著，只是 slurmd 被 OOM killer 殺掉。直接斷電是殺雞用牛刀：多花 10 分鐘開機，還丟掉 /tmp、dmesg 等能找原因的現場。`, effect: () => { G.rebootNode(n, 2, false); inc.flags.restarted = true; } } },
        ];
      },
      solution: ['ping', 'status', 'restart', 'resume'],
      explain: 'Not responding 代表 slurmctld 聯絡不到節點上的 slurmd，不一定是機器掛了。先 ping 分辨「整台當機」或「只是 daemon 掛了」；ping 得到就看 systemctl status slurmd——這裡是被 OOM killer 殺掉（使用者 job 吃光記憶體時常見）。重啟 slurmd 後節點仍停在 DOWN，要用 scontrol update State=RESUME 才會重新接 job。之後可以檢討 cgroup 記憶體限制（ConstrainRAMSpace）避免再發生。',
    },
    // ------------------------------------------------------------------ CDU
    CDU: {
      title: () => `CDU-1 二次側流量過低，冷卻液供水溫度上升`,
      sev: 'crit', impact: 0.05, needsNode: false, weight: 2, unique: true,
      onset(G, inc) { G.S.cool.pumpFail = true; },
      menu(G, inc) {
        const nodes = `gpu[01-${String(G.S.nodes.length).padStart(2, '0')}]`;
        return [
          { id: 'redfish', cmd: `curl -sk -n https://cdu-1/redfish/v1/ThermalEquipment/CDUs/1/Pumps/2 | jq '{Id, Status, PumpSpeedPercent}'`, kind: 'diag', out: () => G.S.cool.pumpFail ? `{\n  "Id": "2",\n  "Status": {\n    "State": "Enabled",\n    "Health": "Critical"\n  },\n  "PumpSpeedPercent": {\n    "Reading": 0,\n    "SpeedRPM": 0\n  }\n}` : `{\n  "Id": "2",\n  "Status": {\n    "State": "StandbySpare",\n    "Health": "OK"\n  },\n  "PumpSpeedPercent": {\n    "Reading": 0,\n    "SpeedRPM": 0\n  }\n}` },
          { id: 'sdr', cmd: `ipmitool -I lanplus -H gpu03-bmc -U admin -E sdr type Temperature`, kind: 'info', out: () => { const t = Math.round(G.S.cool.supply + 22); return `Inlet Temp       | 04h | ok  |  7.1 | 24 degrees C\nCPU1 Temp        | 0Eh | ok  |  3.1 | 61 degrees C\nCPU2 Temp        | 0Fh | ok  |  3.2 | 63 degrees C\nGPU1 Temp        | 30h | ${t > 85 ? 'cr ' : 'ok '} | 41.1 | ${t} degrees C\nGPU2 Temp        | 31h | ${t > 85 ? 'cr ' : 'ok '} | 41.2 | ${t + 1} degrees C`; } },
          { id: 'pl500', cmd: `pdsh -w ${nodes} nvidia-smi -pl 500`, kind: 'act', needs: ['redfish'], out: () => G.plOut(500), onDo: () => { G.S.power.pl = 500; } },
          { id: 'pump', cmd: `🔧 通知廠務：CDU-1 切到備援 Pump 1，並更換故障的 Pump 2`, kind: 'act', needs: ['redfish'], cost: 2, out: () => `廠務值班確認：CDU-1 Pump 1 已接手（N+1 備援），Pump 2 排定更換。\n二次側流量回升中 55 → 118 LPM。`, onDo: () => { G.S.cool.pumpFail = false; } },
          {
            id: 'pl700', cmd: `pdsh -w ${nodes} nvidia-smi -pl 700`, kind: 'act', needs: ['pump', 'pl500'], out: () => G.plOut(700), onDo: () => { G.S.power.pl = 700; },
            early: { sla: 0.5, score: 150, msg: `冷卻還沒恢復就把功耗上限調回 700W：熱負載立刻回升，冷卻液溫度再往上衝。`, effect: () => { G.S.power.pl = 700; G.S.cool.supply += 2; } },
          },
          { id: 'cdurestart', cmd: `🔁 從 CDU 面板重啟整台 CDU-1`, kind: 'bad', out: () => `CDU-1 控制器重新開機中… 所有泵浦停轉 90 秒。`, penalty: { sla: 1, score: 200, msg: `重啟 CDU 會讓「所有」泵浦停轉，正在全速運算的 H200 在幾十秒內就會過熱。冷卻設備出事時先降熱負載、切備援，不要把整個迴路停掉。`, effect: () => { G.S.cool.supply += 5; } } },
          { id: 'scancelall', cmd: `scancel --state=RUNNING --partition=gpu`, kind: 'bad', out: () => NOOUT, penalty: { sla: 2.5, score: 400, msg: `為了降溫把整個 partition 的 job 全殺掉：熱負載是降了，但所有使用者的運算全部白跑。降功耗上限（nvidia-smi -pl）就能大幅減熱，還能讓 job 繼續跑。`, effect: () => G.failAllRunning('scancel by admin') } },
        ];
      },
      solution: ['redfish', 'pl500', 'pump', 'pl700'],
      onResolve(G) { G.S.cool.pumpFail = false; },
      explain: '液冷 CDU 的泵浦故障會讓流量掉、供水溫度一路上升，放著不管 GPU 會降頻、最後觸發熱保護關機——這是最危險的事件之一。正確順序：先查 CDU（Redfish ThermalEquipment）確認是哪顆泵 → 立刻用 nvidia-smi -pl 調低 GPU 功耗上限減少熱負載（job 還能繼續跑，只是稍慢）→ 請廠務切換 N+1 備援泵並更換故障泵 → 溫度恢復後才把功耗上限調回 700W。不要重啟整台 CDU，也不要大量 scancel。',
    },
    // ------------------------------------------------------------------ Ceph（兩種變體共用選單）
    CEPH_DAEMON: cephDef('daemon'),
    CEPH_DISK: cephDef('disk'),
    // ------------------------------------------------------------------ 卡住的 job
    HUNG: {
      title: (n, inc) => `Job ${inc.job} 執行中但 GPU 使用率 0%（疑似 hang）`,
      sev: 'warn', impact: 0.08, needsNode: false, weight: 3, needsJob: true,
      onset(G, inc) { const j = G.pickHealthyJob(); inc.job = j.id; inc.jobRef = j; j.hung = true; inc.node = j.nodes[0]; },
      menu(G, inc) {
        const j = inc.jobRef, nl = G.nodelist(j.nodes), el = G.hms((j.elapsed) * 5 * 60);
        return [
          { id: 'squeue', cmd: `squeue -j ${j.id} -o "%.8i %.8u %.10T %.10M %N"`, kind: 'info', out: () => `   JOBID     USER      STATE       TIME NODELIST\n   ${j.id}   ${(j.user + '        ').slice(0, 6)}    RUNNING    ${el} ${nl}` },
          { id: 'util', cmd: `ssh ${j.nodes[0]} nvidia-smi --query-gpu=index,utilization.gpu,memory.used --format=csv`, kind: 'diag', out: () => 'index, utilization.gpu [%], memory.used [MiB]\n' + [0, 1, 2, 3, 4, 5, 6, 7].map(i => `${i}, 0 %, ${118000 + i * 211} MiB`).join('\n') },
          { id: 'log', cmd: `tail -n 3 /scratch/${j.user}/${j.name}/slurm-${j.id}.out`, kind: 'diag', out: () => `[rank3]:[E ProcessGroupNCCL.cpp:607] [Rank 3] Watchdog caught collective operation timeout: WorkNCCL(SeqNum=88213, OpType=ALLREDUCE, NumelIn=262144000, NumelOut=262144000, Timeout(ms)=1800000) ran for 1800094 milliseconds before timing out.\n[rank3]:[E ProcessGroupNCCL.cpp:1316] [PG 0 Rank 3] NCCL watchdog thread terminated with exception\nstep 18400 | loss 1.912 | ckpt saved: step_18000` },
          { id: 'showjob', cmd: `scontrol show job ${j.id}`, kind: 'info', out: () => `JobId=${j.id} JobName=${j.name}\n   UserId=${j.user}(10${j.id % 90 + 10}) GroupId=ml(2000) MCS_label=N/A\n   Priority=4294 Nice=0 Account=ml QOS=normal\n   JobState=RUNNING Reason=None Dependency=(null)\n   Requeue=1 Restarts=0 BatchFlag=1 Reboot=0 ExitCode=0:0\n   RunTime=${el} TimeLimit=2-00:00:00 TimeMin=N/A\n   Partition=gpu AllocNode:Sid=login01:88123\n   NodeList=${nl}\n   NumNodes=${j.nodes.length} NumCPUs=${224 * j.nodes.length} NumTasks=${8 * j.nodes.length} CPUs/Task=28\n   TRES=cpu=${224 * j.nodes.length},gres/gpu=${8 * j.nodes.length},node=${j.nodes.length}` },
          { id: 'requeue', cmd: `scontrol requeue ${j.id}`, kind: 'act', needs: ['util', 'log'], out: () => NOOUT, onDo: () => G.requeueJob(j) },
          { id: 'scancel', cmd: `scancel ${j.id}`, kind: 'alt', needs: ['util'], out: () => NOOUT, onDo: () => G.cancelJob(j), penalty: { sla: 0, score: 150, msg: `job 是清掉了，但使用者得自己發現、自己重送。這個 job 有 checkpoint 且 Requeue=1，用 scontrol requeue 讓它自動從 checkpoint 接著跑更好。` } },
          { id: 'scanceluser', cmd: `scancel -u ${j.user}`, kind: 'bad', out: () => NOOUT, penalty: { sla: 1.5, score: 300, msg: `scancel -u 會殺掉這個使用者「所有」的 job，包括正常在跑的。只處理有問題的那一個 job。`, effect: () => G.cancelUserJobs(j.user, j) } },
          { id: 'down', cmd: `scontrol update NodeName=${j.nodes[0]} State=DOWN Reason="hung job"`, kind: 'bad', out: () => NOOUT, penalty: { sla: 1, score: 200, msg: `把節點設 DOWN 會強制殺掉上面的 job，節點本身卻沒壞，還得再 RESUME。問題在 job（NCCL collective 卡住），不是節點。`, effect: () => { G.cancelJob(j); const nd = G.node(j.nodes[0]); nd.down = true; nd.reason = 'hung job'; G.later(3, () => { nd.down = false; nd.reason = ''; G.log(`${nd.name} 已被同事 RESUME`); }); } } },
        ];
      },
      solution: ['util', 'log', 'requeue'],
      explain: 'Job 狀態是 RUNNING 不代表它真的在算。GPU 使用率 0% 但記憶體還被佔著、log 出現 NCCL watchdog timeout，表示分散式訓練的 collective（AllReduce）卡死，常見於某個 rank 掛掉或網路抖動。這個 job 有 checkpoint 且 Requeue=1，用 scontrol requeue 讓 Slurm 把它放回佇列、從最近的 checkpoint 重新跑，對使用者最友善。不要用 scancel -u 或把節點設 DOWN 這種大範圍手段。',
    },
    // ------------------------------------------------------------------ IB link flapping
    IB: {
      title: n => `InfiniBand 連結抖動 — ${n} mlx5_3 反覆 down/up，NCCL job 失敗`,
      sev: 'warn', impact: 0.12, needsNode: true, weight: 2,
      onset(G, inc) { G.faultNode(inc.node, inc, 'ib'); },
      menu(G, inc) {
        const n = inc.node;
        const ib = up => `CA 'mlx5_3'\n\tCA type: MT4129\n\tNumber of ports: 1\n\tFirmware version: 28.39.1002\n\tHardware version: 0\n\tNode GUID: 0xa088c20300f1${(30 + parseInt(n.slice(3))).toString(16)}2c\n\tSystem image GUID: 0xa088c20300f1${(30 + parseInt(n.slice(3))).toString(16)}2c\n\tPort 1:\n\t\tState: ${up ? 'Active' : 'Down'}\n\t\tPhysical state: ${up ? 'LinkUp' : 'Polling'}\n\t\tRate: ${up ? 400 : 10}\n\t\tBase lid: ${up ? 40 + parseInt(n.slice(3)) : 65535}\n\t\tLMC: 0\n\t\tSM lid: 1\n\t\tCapability mask: 0xa751e848\n\t\tPort GUID: 0xa088c20300f1${(30 + parseInt(n.slice(3))).toString(16)}2c\n\t\tLink layer: InfiniBand`;
        return [
          { id: 'ibstat', cmd: `ssh ${n} ibstat mlx5_3`, kind: 'diag', out: () => ib(inc.flags.reseated) },
          { id: 'drain', cmd: `scontrol update NodeName=${n} State=DRAIN Reason="IB mlx5_3 flapping"`, kind: 'act', needs: ['ibstat'], out: () => NOOUT, onDo: () => G.drainNode(n, 'IB mlx5_3 flapping') },
          {
            id: 'reseat', cmd: `🔌 派現場工程師重新插拔 ${n} mlx5_3 的 OSFP 光纖模組`, kind: 'act', needs: ['drain'], cost: 2, out: () => `現場回報：${n} 背板 port 4 OSFP 模組重新插拔完成，光纖端面已清潔。`, onDo: () => { inc.flags.reseated = true; },
            early: { sla: 0.6, score: 120, msg: `節點還在接 job 就去拔線：剛派上去的 multi-node job 立刻 NCCL error 掛掉。先 DRAIN 再動實體線路。`, effect: () => G.failJobsOn(n, 'IB link pulled') },
          },
          { id: 'verify', cmd: `ssh ${n} ibstat mlx5_3 | grep -E "State|Rate"`, kind: 'verify', needs: ['reseat'], out: () => `\t\tState: Active\n\t\tPhysical state: LinkUp\n\t\tRate: 400`, outBad: () => `\t\tState: Down\n\t\tPhysical state: Polling\n\t\tRate: 10` },
          {
            id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'act', needs: ['verify'], out: () => NOOUT, onDo: () => G.resumeNode(n),
            early: { sla: 0.8, score: 150, msg: `IB 鏈路還沒恢復就 RESUME，新的 multi-node job 一上去就 NCCL timeout。`, effect: () => G.resumeNode(n, true) },
          },
          { id: 'openibd', cmd: `ssh ${n} systemctl restart openibd`, kind: 'bad', out: () => NOOUT, penalty: { sla: 0.4, score: 100, msg: `Physical state: Polling 表示實體層根本沒建立連線（線材／光模組問題），重啟驅動堆疊不會修好實體鏈路。` } },
          { id: 'perf', cmd: `ssh ${n} perfquery -x`, kind: 'info', out: () => `# Port extended counters: Lid ${40 + parseInt(n.slice(3))} port 1 (CapMask: 0x5A00)\nPortSelect:......................1\nCounterSelect:...................0x0000\nPortXmitData:....................918273645120\nPortRcvData:.....................917733102344\nPortXmitPkts:....................2210448871\nPortRcvPkts:.....................2209981112\nPortUnicastXmitPkts:.............2210448871\nPortUnicastRcvPkts:..............2209981112` },
        ];
      },
      solution: ['ibstat', 'drain', 'reseat', 'verify', 'resume'],
      explain: '大型訓練 job 跨節點用 NCCL over InfiniBand，任何一條 400G NDR 鏈路抖動，整個 job 的 AllReduce 都會 timeout。ibstat 的 Physical state: Polling 表示實體層沒連上（光模組、線材、端面髒污最常見），軟體重啟沒用。正確流程：ibstat 確認 → DRAIN 避免新 job 進來 → 現場重新插拔／清潔或更換光模組 → 確認 State: Active、Rate: 400 → RESUME。',
    },
    // ------------------------------------------------------------------ 電力超限
    POWER: {
      title: () => `電力告警 — UPS 維護中，機櫃電力上限降為 110 kW，目前超標`,
      sev: 'crit', impact: 0.1, needsNode: false, weight: 2, unique: true,
      onset(G, inc) { G.S.power.cap = 110; G.S.power.capUntil = G.S.tick + 18; },
      menu(G, inc) {
        const nodes = `gpu[01-${String(G.S.nodes.length).padStart(2, '0')}]`;
        return [
          { id: 'dcmi', cmd: `ipmitool -I lanplus -H gpu01-bmc -U admin -E dcmi power reading`, kind: 'diag', out: () => { const w = Math.round(G.nodeDraw(G.S.nodes[0]) * 1000); return `\n    Instantaneous power reading:              ${String(w).padStart(5)} Watts\n    Minimum during sampling period:            2140 Watts\n    Maximum during sampling period:           ${String(Math.max(w, 10342)).padStart(5)} Watts\n    Average power reading over sample period: ${String(Math.round(w * 0.97)).padStart(5)} Watts\n    IPMI timestamp:                           ${G.fmtCtime(G.now())}\n    Sampling period:                          00000005 Seconds.\n    Power reading state is:                   activated\n`; } },
          { id: 'pl500', cmd: `pdsh -w ${nodes} nvidia-smi -pl 500`, kind: 'act', needs: ['dcmi'], out: () => G.plOut(500), onDo: () => { G.S.power.pl = 500; } },
          { id: 'poweroff', cmd: `ipmitool -I lanplus -H gpu01-bmc -U admin -E chassis power off`, kind: 'bad', out: () => 'Chassis Power Control: Down/Off', penalty: { sla: 1.5, score: 250, msg: `直接把有 job 在跑的節點斷電：job 全毀、節點還得重新開機。降低整體功耗上限就能讓所有 job 繼續跑。`, effect: () => { G.failJobsOn('gpu01', 'chassis power off'); G.rebootNode('gpu01', 4, false, true); } } },
          { id: 'ctld', cmd: `systemctl restart slurmctld`, kind: 'bad', out: () => NOOUT, penalty: { sla: 0.3, score: 80, msg: `重啟 slurmctld 不會降低任何一瓦功耗，只會讓排程短暫中斷。` } },
          { id: 'sinfo', cmd: `sinfo -N -o "%N %T %e"`, kind: 'info', out: () => 'NODELIST STATE FREE_MEM\n' + G.S.nodes.map(nd => `${nd.name} ${G.slurmState(nd).toLowerCase()} ${nd.jobId ? 1210331 : 2001876}`).join('\n') },
        ];
      },
      solution: ['dcmi', 'pl500'],
      explain: 'UPS 維護時供電容量下降，如果整排機櫃持續超過上限，斷路器會跳脫，好幾台節點同時斷電。最快又不犧牲 job 的做法是用 nvidia-smi -pl 降低每張 GPU 的功耗上限（H200 預設 700W）：一台 HGX 從約 10 kW 降到約 8 kW，job 只是稍微變慢。ipmitool dcmi power reading 可以讀節點的實際耗電。維護結束、上限恢復後再把 -pl 調回去（遊戲會自動處理）。',
    },
  };

  function cephDef(variant) {
    return {
      title: () => `Ceph HEALTH_WARN — 1 osds down，PG degraded`,
      sev: 'warn', impact: 0.1, needsNode: false, weight: 2, unique: 'ceph',
      onset(G, inc) { inc.osd = 13; G.S.ceph.down = 1; },
      menu(G, inc) {
        const fsid = '3f1c2a9e-8b7d-4c1e-9a55-2d4e6f7a8b90';
        const ok = () => G.S.ceph.down === 0;
        const st = () => ok() ? `  cluster:\n    id:     ${fsid}\n    health: HEALTH_OK\n\n  services:\n    mon: 3 daemons, quorum ceph-node1,ceph-node2,ceph-node3 (age 3w)\n    mgr: ceph-node1(active, since 3w), standbys: ceph-node2\n    mds: 1/1 daemons up, 1 standby\n    osd: ${G.S.ceph.total} osds: ${G.S.ceph.total} up (since 20s), ${G.S.ceph.total} in (since 5w)\n\n  data:\n    volumes: 1/1 healthy\n    pools:   4 pools, 1153 pgs\n    objects: 412.33k objects, 1.5 TiB\n    usage:   4.6 TiB used, 79 TiB / 84 TiB avail\n    pgs:     1153 active+clean\n\n  io:\n    client:   1.9 GiB/s rd, 812 MiB/s wr, 14.2k op/s rd, 6.1k op/s wr\n    recovery: 512 MiB/s, 141 objects/s`
          : `  cluster:\n    id:     ${fsid}\n    health: HEALTH_WARN\n            1 osds down\n            Degraded data redundancy: 41237/1236981 objects degraded (3.334%), 97 pgs degraded, 97 pgs undersized\n\n  services:\n    mon: 3 daemons, quorum ceph-node1,ceph-node2,ceph-node3 (age 3w)\n    mgr: ceph-node1(active, since 3w), standbys: ceph-node2\n    mds: 1/1 daemons up, 1 standby\n    osd: 24 osds: 23 up (since ${(G.S.tick - inc.at) * 5 + 2}m), ${inc.flags.out ? 23 : 24} in (since 5w)\n\n  data:\n    volumes: 1/1 healthy\n    pools:   4 pools, 1153 pgs\n    objects: 412.33k objects, 1.5 TiB\n    usage:   4.6 TiB used, 79 TiB / 84 TiB avail\n    pgs:     41237/1236981 objects degraded (3.334%)\n             1056 active+clean\n             97   active+undersized+degraded`;
        return [
          { id: 'cephs', cmd: 'ceph -s', kind: 'info', out: st },
          { id: 'detail', cmd: 'ceph health detail', kind: 'diag', out: () => `HEALTH_WARN 1 osds down; Degraded data redundancy: 41237/1236981 objects degraded (3.334%), 97 pgs degraded, 97 pgs undersized\n[WRN] OSD_DOWN: 1 osds down\n    osd.13 (root=default,host=ceph-node3) is down\n[WRN] PG_DEGRADED: Degraded data redundancy: 41237/1236981 objects degraded (3.334%), 97 pgs degraded, 97 pgs undersized\n    pg 2.1a is stuck undersized for ${(G.S.tick - inc.at) * 5 + 2}m, current state active+undersized+degraded, last acting [5,20]\n    pg 2.3f is stuck undersized for ${(G.S.tick - inc.at) * 5 + 2}m, current state active+undersized+degraded, last acting [9,2]\n    ...` },
          { id: 'tree', cmd: 'ceph osd tree', kind: 'info', out: () => G.osdTree(13) },
          { id: 'smart', cmd: 'ssh ceph-node3 smartctl -H /dev/nvme5n1', kind: 'diag', out: () => `smartctl 7.2 2020-12-30 r5155 [x86_64-linux-5.15.0-125-generic] (local build)\nCopyright (C) 2002-20, Bruce Allen, Christian Franke, www.smartmontools.org\n\n=== START OF SMART DATA SECTION ===\n` + (variant === 'disk' ? `SMART overall-health self-assessment test result: FAILED!\n- NVM subsystem reliability has been degraded` : `SMART overall-health self-assessment test result: PASSED`) },
          { id: 'journal', cmd: 'ssh ceph-node3 journalctl -u ceph-osd@13 -n 3 --no-pager', kind: 'info', out: () => { const J = `${G.fmtJournal(inc.at)} ceph-node3 `; return variant === 'disk' ? J + `ceph-osd[41822]: bdev(0x55d4c8e2e000 /var/lib/ceph/osd/ceph-13/block) _aio_thread got r=-5 ((5) Input/output error)\n` + J + `ceph-osd[41822]: ./src/blk/kernel/KernelDevice.cc: 604: ceph_abort_msg("Unexpected IO error. This may suggest a hardware issue. Please check your kernel log!")\n` + J + `systemd[1]: ceph-osd@13.service: Main process exited, code=killed, status=6/ABRT` : J + `ceph-osd[41822]: tcmalloc: large alloc 8589934592 bytes == (nil)\n` + J + `kernel: Out of memory: Killed process 41822 (ceph-osd) total-vm:19873312kB\n` + J + `systemd[1]: ceph-osd@13.service: Main process exited, code=killed, status=9/KILL`; } },
          {
            id: 'restart', cmd: 'ssh ceph-node3 systemctl restart ceph-osd@13', kind: variant === 'daemon' ? 'act' : 'bad', needs: ['detail', 'smart'], out: () => NOOUT,
            onDo: () => { G.S.ceph.down = 0; },
            penalty: variant === 'disk' ? { sla: 0.8, score: 150, msg: `SMART 已經 FAILED、journal 有 I/O error：OSD 起來幾秒就因為讀寫錯誤再次 abort，造成 OSD flapping，PG 反覆 peering 讓整個叢集 I/O 卡頓。` } : null,
          },
          { id: 'verify', cmd: 'ceph -s | grep health', kind: 'verify', needs: ['restart'], out: () => '    health: HEALTH_OK', outBad: () => '    health: HEALTH_WARN' },
          {
            id: 'out', cmd: 'ceph osd out osd.13', kind: variant === 'disk' ? 'act' : 'bad', needs: ['detail', 'smart'], out: () => 'marked out osd.13. ', onDo: () => { inc.flags.out = true; },
            penalty: variant === 'daemon' ? { sla: 0.5, score: 120, msg: `硬碟是健康的（SMART PASSED，journal 顯示是 OOM）。把它 out 會觸發大量不必要的資料搬移（backfill），拖慢全叢集 I/O 好幾個小時。重啟 OSD daemon 就好。` } : null,
          },
          { id: 'safe', cmd: 'ceph osd safe-to-destroy osd.13', kind: 'verify', needs: ['out'], out: () => 'OSD(s) 13 are safe to destroy without reducing data durability.', outBad: () => 'Error EBUSY: OSD(s) 13 have 97 pgs currently mapped to them. ' },
          {
            id: 'purge', cmd: 'ceph osd purge 13 --yes-i-really-mean-it', kind: variant === 'disk' ? 'act' : 'bad', needs: ['safe'], out: () => 'purged osd.13',
            onDo: () => { G.S.ceph.down = 0; G.S.ceph.total = 23; if (G.S.spares.disk > 0) { G.S.spares.disk--; G.later(6, () => { G.S.ceph.total = 24; G.log('ceph-node3 已換上新 NVMe，osd.13 重建完成（ceph orch daemon add osd）'); }); } },
            early: { sla: 3, score: 500, msg: `資料還沒完成搬移（safe-to-destroy 回 EBUSY）就 purge：還在 degraded 的 PG 失去最後一份副本，部分物件 unfound，CephFS 上的使用者檔案讀取報錯！`, effect: () => { G.S.ceph.down = 1; } },
            penalty: variant === 'daemon' ? { sla: 4, score: 600, msg: `你 purge 了一顆「健康」的 OSD！硬碟沒壞（SMART PASSED），只是 daemon 被 OOM 殺掉。purge 會把它從 CRUSH map 與 auth 永久刪除，97 個 degraded PG 少了一份副本來源，叢集進入 HEALTH_ERR。`, effect: () => { G.S.ceph.err = true; inc.impact *= 2.5; } } : null,
          },
        ];
      },
      solution: variant === 'daemon' ? ['detail', 'smart', 'restart', 'verify'] : ['detail', 'smart', 'out', 'safe', 'purge'],
      onResolve(G) { G.S.ceph.down = 0; G.S.ceph.err = false; },
      explain: variant === 'daemon'
        ? 'OSD down 有兩種完全不同的原因：daemon 掛掉，或硬碟壞了。先 ceph health detail 找出是哪顆 OSD、在哪台主機，再用 smartctl 看硬碟健康。這次 SMART PASSED（journal 顯示是 OOM），硬碟沒事 → 直接 systemctl restart ceph-osd@13，再用 ceph -s 確認 HEALTH_OK。千萬不要對健康的 OSD 做 out 或 purge：前者造成大量不必要的 backfill，後者是永久刪除。'
        : 'OSD down 有兩種完全不同的原因：daemon 掛掉，或硬碟壞了。這次 smartctl 回報 FAILED，硬碟本身在退化，重啟只會讓 OSD flapping。正確流程：ceph osd out 讓資料搬到其他 OSD → 用 ceph osd safe-to-destroy 確認資料已完整複製（沒確認就刪 = 可能遺失資料）→ ceph osd purge 移除 → 換新碟重建 OSD。',
    };
  }

  window.HPC_INCIDENTS = DEFS;
})();
