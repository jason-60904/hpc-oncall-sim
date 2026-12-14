/* HPC On-Call Sim — 事件（incident）定義
 * 每個事件 = 觸發效果 + 一組可選動作（真實指令）+ 正確解法 + 繁中解說。
 * 動作 kind：
 *   diag   唯讀診斷，隨時可做；若在 solution 中，做過即記為完成
 *   verify 唯讀驗證；needs 都完成（且 ready() 為真）才算數，否則只顯示「尚未恢復」的輸出（不扣分、不記完成）
 *   act    會改變系統。指令一律真的執行；止血動作（DRAIN、降功耗）needs 為空、不扣分。
 *          needs 未完成 → 照樣套用 onDo，另外扣分「一次」並套用 early.effect；
 *          early.partial = true（例如 RESUME）代表放行了但沒修好：只套用 early.effect、不記完成。
 *          early 可以是函式（依狀況回傳不同後果）。
 *   info   無害的參考指令，只花時間（可帶 onDo）
 *   warn   能做、但不必要：照樣執行，小扣分一次
 *   bad    錯誤／破壞性操作 → 懲罰一次（可能升級事件）
 *   alt    能解決但不是最佳的做法（結案但扣分）
 * 事件可有 prio（越小越優先，用於排序）、waived(G, inc)（某些步驟在特定狀況下免做）、solution 可為函式。
 */
(function () {
  'use strict';
  const BUS = ['18', '2A', '3A', '5D', '9A', 'AB', 'BA', 'DB'];
  const DRIVER = '550.127.08', CUDA = '12.4';
  const busId = i => `00000000:${BUS[i]}:00.0`;
  const pciShort = i => `0000:${BUS[i].toLowerCase()}:00`;
  // GPU 上游的 PCIe root port（模擬）：同一個 domain，bus 取 GPU bus 往前 2（GPU 的 bus 最小是 0x18，不會變成負數）
  const rootPortBdf = i => `0000:${(parseInt(BUS[i], 16) - 2).toString(16).padStart(2, '0')}:01.0`;

  function smiHeader(G) {
    return `==============NVSMI LOG==============\n\nTimestamp                                 : ${G.fmtCtime(G.now())}\nDriver Version                            : ${DRIVER}\nCUDA Version                              : ${CUDA}\n\nAttached GPUs                             : 8\n`;
  }
  function rowRemap(G, gi, o) {
    // failure = 某個 bank 的備用 row 用光（落在 None 桶）；總 bank 數 2560 為模擬值，未經官方文件驗證
    const h = o.fail ? { max: 2559, high: 0, none: 1 } : { max: 2559, high: 1, none: 0 };
    return smiHeader(G) + `GPU ${busId(gi)}\n    Remapped Rows\n        Correctable Error                 : 0\n        Uncorrectable Error               : ${o.unc}\n        Pending                           : ${o.pending ? 'Yes' : 'No'}\n        Remapping Failure Occurred        : ${o.fail ? 'Yes' : 'No'}\n        Bank Remap Availability Histogram\n            Max                           : ${h.max} bank(s)\n            High                          : ${h.high} bank(s)\n            Partial                       : 0 bank(s)\n            Low                           : 0 bank(s)\n            None                          : ${h.none} bank(s)\n`;
  }
  function eccOut(G, gi, unc, corr) {
    return smiHeader(G) + `GPU ${busId(gi)}\n    ECC Mode\n        Current                           : Enabled\n        Pending                           : Enabled\n    ECC Errors\n        Volatile\n            SRAM Correctable              : 0\n            SRAM Uncorrectable Parity     : 0\n            SRAM Uncorrectable SEC-DED    : 0\n            DRAM Correctable              : ${corr}\n            DRAM Uncorrectable            : ${unc}\n        Aggregate\n            SRAM Correctable              : 0\n            SRAM Uncorrectable Parity     : 0\n            SRAM Uncorrectable SEC-DED    : 0\n            DRAM Correctable              : ${corr + 11}\n            DRAM Uncorrectable            : ${unc}\n            SRAM Threshold Exceeded       : No\n`;
  }
  // 精簡版 nvidia-smi 表格
  function smiTable(G, o) {
    const pad = (s, n) => (String(s) + ' '.repeat(n)).slice(0, n);
    let s = `${G.fmtCtime(G.now())}\n+-----------------------------------------------------------------------------------------+\n| NVIDIA-SMI ${DRIVER}             Driver Version: ${DRIVER}     CUDA Version: ${CUDA}     |\n|-----------------------------------------+------------------------+----------------------+\n| GPU  Name                 Persistence-M | Bus-Id          Disp.A | Volatile Uncorr. ECC |\n| Fan  Temp   Perf          Pwr:Usage/Cap |           Memory-Usage | GPU-Util  Compute M. |\n|                                         |                        |               MIG M. |\n|=========================================+========================+======================|\n`;
    for (let i = 0; i < 8; i++) {
      const t = 30 + ((i * 7) % 5), w = 72 + i * 3;
      s += `| ${i}  NVIDIA H200                    On  |   ${busId(i)} Off |                    0 |\n| N/A   ${t}C    P0            ${w}W /  ${o.pl || 700}W |       0MiB / 143771MiB |      0%      Default |\n|                                         |                        |             Disabled |\n+-----------------------------------------+------------------------+----------------------+\n`;
    }
    s += `\n+-----------------------------------------------------------------------------------------+\n| Processes:                                                                              |\n|  GPU   GI   CI        PID   Type   Process name                              GPU Memory |\n|=========================================================================================|\n|  No running processes found                                                             |\n+-----------------------------------------------------------------------------------------+`;
    return pad('', 0) + s;
  }
  const NOOUT = '';   // scontrol update / reboot 成功時沒有輸出
  function scontrolNode(G, n, state, reason) {
    return `NodeName=${n} Arch=x86_64 CoresPerSocket=56\n   CPUAlloc=0 CPUEfctv=224 CPUTot=224 CPULoad=0.03\n   AvailableFeatures=h200,ib\n   ActiveFeatures=h200,ib\n   Gres=gpu:h200:8\n   NodeAddr=${n} NodeHostName=${n} Version=23.11.10\n   OS=Linux 5.14.0-427.13.1.el9_4.x86_64\n   RealMemory=2063000 AllocMem=0 FreeMem=N/A Sockets=2 Boards=1\n   State=${state} ThreadsPerCore=2 TmpDisk=0 Weight=1 Owner=N/A MCS_label=N/A\n   Partitions=gpu\n   BootTime=2026-11-12T09:14:33 SlurmdStartTime=2026-11-12T09:15:02\n   CfgTRES=cpu=224,mem=2063000M,billing=224,gres/gpu=8\n   AllocTRES=\n   CurrentWatts=0 AveWatts=0\n` + (reason ? `   Reason=${reason}\n` : '');
  }

  // ---------- 通用：GPU XID 類事件的動作選單（94/95 共用，必須看診斷輸出才知道是哪一種） ----------
  // 94：contained，節點仍可排程，挑時間用 scontrol reboot ASAP 處理。
  // 95-A：uncontained，需要 reset GPU（HGX 通常整機重開），重開後驗證、RESUME。
  // 95-B（inc.flags.fail）：row-remap failure flag 已設起，要 field diag 驗證後才能 RMA。
  function eccMenu(G, inc, variant) {
    const n = inc.node, gi = inc.gpu, d = G.fmtDmesg(inc.at);
    const fail = variant === 95 && !!inc.flags.fail;
    const remapState = () => fail ? { unc: 8, pending: false, fail: true } : { unc: 1, pending: !inc.flags.booted, fail: false };
    const lines = variant === 94
      ? `[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 94, pid=2214871, name=python3, Contained: SM (0x1). RST: No, D-RST: No\n[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 63, pid='<unknown>', name=<unknown>, Row Remapper: New row (0x00000000071c4e20) marked for remapping, reset gpu to activate.`
      : `[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 95, pid=2214871, name=python3, Uncontained: FBHUB. RST: Yes, D-RST: No`;
    // NVIDIA Xid 目錄：Xid 94／95「Xid 45 will be seen in relation to this error」（受影響的 channel 被移除）
    const xid45 = `\n[${d}] NVRM: Xid (PCI:${pciShort(gi)}): 45, pid=2214871, name=python3, Ch 00000008`;
    const fieldiagOut = () => fail
      ? `Field Diagnostic（模擬輸出）：${n} GPU${gi}\n  Row-remapping failure flag ... SET\n  Result: FAIL — row-remap failure 經驗證，符合 RMA 條件`
      : `Field Diagnostic（模擬輸出）：${n} GPU${gi}\n  Row-remapping failure flag ... not set\n  Result: PASS — 沒有 row-remap failure，不符合 RMA 條件`;
    return [
      { id: 'dmesg', cmd: `ssh ${n} dmesg -T | grep -i xid`, kind: 'diag', out: () => lines + xid45 },
      { id: 'remap', cmd: `ssh ${n} nvidia-smi -q -d ROW_REMAPPER -i ${gi}`, kind: 'diag', out: () => rowRemap(G, gi, remapState()) },
      { id: 'ecc', cmd: `ssh ${n} nvidia-smi -q -d ECC -i ${gi}`, kind: 'info', out: () => eccOut(G, gi, variant === 94 || !fail ? 1 : 8, 0) },
      {
        // ASAP = 立刻 DRAIN、等 job 跑完才重開（不會殺 job）；nextstate=DOWN = 開機後先不放行，驗證完再 RESUME
        id: 'reboot', cmd: `scontrol reboot ASAP nextstate=DOWN reason="XID${variant} GPU${gi} reset" ${n}`,
        kind: 'act', needs: ['dmesg', 'remap'], out: () => NOOUT,
        onDo: () => { const nd = G.node(n); if (nd.rebootReq || G.S.tick < nd.rebootUntil || inc.flags.booted) return; inc.flags.rebootSched = true; inc.impact = Math.min(inc.impact, 0.02); G.rebootASAP(n, 2, 'DOWN', () => { inc.flags.booted = true; }); },
      },
      {
        id: 'remap2', cmd: `ssh ${n} nvidia-smi -q -d ROW_REMAPPER -i ${gi}   # 重開後再確認一次`, kind: 'verify', needs: ['reboot'], ready: () => !!inc.flags.booted,
        out: () => rowRemap(G, gi, remapState()), outBad: () => rowRemap(G, gi, remapState()),
        hint: () => inc.flags.rebootSched ? `節點還沒重開完（要等上面的 job 跑完，再開機約 10 分鐘）：請按「等待」讓時間過去，再查一次。現在看到的 Pending: Yes 是重開前的狀態，不扣分。` : `還沒重開，GPU 沒有 reset，row remap 不會生效（Pending 還是 Yes）。不扣分。`,
      },
      {
        id: 'drain', cmd: `scontrol update NodeName=${n} State=DRAIN Reason="XID${variant} GPU${gi} ECC"`,
        kind: variant === 94 ? 'info' : 'act', needs: [], out: () => NOOUT,
        onDo: () => G.drainNode(n, `XID${variant} GPU${gi} ECC`, inc),
      },
      { id: 'fieldiag', cmd: `🧪 對 ${n} GPU${gi} 執行 NVIDIA Field Diagnostic（官方 RMA 驗證工具）`, kind: 'diag', cost: 3, out: fieldiagOut },
      {
        id: 'rma', cmd: `📦 換上備品 H200 並對 ${n} GPU${gi} 開 vendor RMA`, kind: fail ? 'act' : 'bad', needs: ['dmesg', 'remap', 'drain', 'fieldiag'], out: () => G.S.spares.gpu > 0 ? `備品庫存 H200 SXM x${G.S.spares.gpu} → 領出 1 張，現場工程師換卡中（約 15 分鐘）。\nRMA case #NV-${100000 + inc.id * 37} 已建立，附上 nvidia-bug-report.log.gz` : `備品庫存 H200 SXM x0 → 無備品可換。\nRMA case #NV-${100000 + inc.id * 37} 已建立，${n} 維持 DRAIN 等待原廠寄件（約 2 小時）。`,
        onDo: () => G.rmaNode(n),
        early: { sla: 0.3, score: 100, msg: `沒有先用 Field Diagnostic 驗證就開 RMA。NVIDIA 的 RMA 準則是「row-remapping failure flag 已設起，並且經 Field Diagnostic 驗證」，缺這一步原廠可能退件。` },
        penalty: { sla: 0.5, score: 300, msg: `${variant === 94 ? 'XID 94 是「已被隔離」的 ECC 錯誤' : '這張卡只是 uncontained ECC，需要 reset GPU'}，而且 Remapping Failure = No、還有可用 bank：重開讓 row remap 生效即可，不需要換卡。你用掉了一張寶貴的備品 GPU。`, effect: () => { if (G.S.spares.gpu > 0) G.S.spares.gpu--; } },
      },
      fail
        ? { id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'bad', out: () => NOOUT, penalty: { sla: 1, score: 200, msg: `Remapping Failure Occurred = Yes：備用 row 已經用完，這張卡不能放回去。新 job 一上去又會噴 XID，要保持 DRAIN，走 Field Diagnostic → RMA。`, effect: () => G.resumeNode(n, true) } }
        : {
          id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'act', needs: ['remap2'], out: () => NOOUT, onDo: () => G.resumeNode(n),
          // 遊戲把「RESUME」簡化成同時取消還在排隊的 reboot（解除 DRAIN 等於讓節點不必等重開）；Slurm 正式取消排隊重開的指令是 scontrol cancel_reboot <node>
          early: () => { const queued = !!G.node(n).rebootReq; return { sla: 0.8, score: 150, partial: true, msg: `還沒確認 row remap 生效（Pending: No、Failure: No）就 RESUME：如果 GPU 沒 reset 成功，新 job 一上去又會掛。` + (G.S.tick < G.node(n).rebootUntil ? ` 節點現在還在重開，開機完成後會維持 DOWN（nextstate=DOWN），等驗證完再 RESUME。` : '') + (queued ? ` 而且遊戲把這個 RESUME 視為取消了排隊中的重開（Slurm 正式的取消指令是 scontrol cancel_reboot ${n}），之後要重新下 scontrol reboot ASAP。` : ''), effect: () => { if (queued) { inc.done.delete('reboot'); inc.flags.rebootSched = false; } G.resumeNode(n, true); } }; },
        },
    ];
  }

  const DEFS = {
    // ------------------------------------------------------------------ XID 79
    XID79: {
      title: n => `GPU XID 79 — ${n} 有一張 GPU 從 PCIe 匯流排上消失`,
      sev: 'crit', impact: 0.14, needsNode: true, weight: 3,
      onset(G, inc) { inc.gpu = G.int(0, 7); if (inc.flags.recur === undefined) inc.flags.recur = G.rand() < 0.3; G.faultNode(inc.node, inc, 'gpu'); },
      menu(G, inc) {
        const n = inc.node, gi = inc.gpu, d = G.fmtDmesg(inc.at);
        const nd = () => G.node(n);
        const recurred = () => !!inc.flags.recurred;
        const badOut = () => `Unable to determine the device handle for GPU${pciShort(gi)}.0: Unknown Error`;
        const xid79 = ts => `[${ts}] NVRM: Xid (PCI:${pciShort(gi)}): 79, pid='<unknown>', name=<unknown>, GPU has fallen off the bus.`;
        return [
          // 冷開機（power cycle）後 kernel ring buffer 清空：dmesg 看不到開機前的紀錄（要用 journalctl -k -b -1）；復發時看得到開機後的新 Xid 79
          { id: 'dmesg', cmd: `ssh ${n} dmesg -T | grep -i xid`, kind: 'diag', out: () => !inc.flags.cycled ? xid79(d) : recurred() ? xid79(G.fmtDmesg(inc.flags.recurAt)) : NOOUT },
          { id: 'jprev', cmd: `ssh ${n} journalctl -k -b -1 | grep -i xid`, kind: 'info', out: () => inc.flags.cycled ? `${G.fmtJournal(inc.at)} ${n} kernel: NVRM: Xid (PCI:${pciShort(gi)}): 79, pid='<unknown>', name=<unknown>, GPU has fallen off the bus.` : NOOUT,
            // 重開後查「上一次開機」的 kernel log，一樣算是確認了 Xid 79（蒐證完成）
            onDo: () => { if (inc.flags.cycled) inc.done.add('dmesg'); } },
          // 蒐集證據（可選）：SEL 存在 BMC 上，斷電也不會消失，隨時可以查；斷電前先看過、記下來，之後比較好對照。
          // 上一次開機的 kernel log（journalctl -k -b -1）則要在重開後才看得到。
          { id: 'sel', cmd: `ipmitool -I lanplus -H ${n}-bmc -U admin -E sel elist`, kind: 'info', out: () => { const p2 = x => String(x).padStart(2, '0'); const d = G.date(inc.at), dt = `${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())}/${d.getUTCFullYear()}`, tm = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
            return `   1a1 | ${dt} | ${tm} | Critical Interrupt #0xd1 | Bus Uncorrectable error | Asserted\n   1a2 | ${dt} | ${tm} | Temperature #0x3f | Upper Non-critical going high | Asserted`; } },
          { id: 'aer', cmd: `ssh ${n} journalctl -k | grep -iE 'aer|pcie'`, kind: 'info', out: () => `${G.fmtJournal(inc.at)} ${n} kernel: pcieport ${rootPortBdf(gi)}: AER: Uncorrected (Fatal) error received: ${pciShort(gi)}.0\n${G.fmtJournal(inc.at)} ${n} kernel: nvidia ${pciShort(gi)}.0: PCIe Bus Error: severity=Uncorrected (Fatal), type=Transaction Layer, (Receiver ID)` },
          { id: 'drain', cmd: `scontrol update NodeName=${n} State=DRAIN Reason="XID79 GPU${gi} off bus"`, kind: 'act', needs: [], out: () => NOOUT, onDo: () => G.drainNode(n, `XID79 GPU${gi} off bus`, inc) },
          {
            id: 'cycle', cmd: `ipmitool -I lanplus -H ${n}-bmc -U admin -E chassis power cycle`, kind: 'act', needs: ['drain'], cost: 1, out: () => 'Chassis Power Control: Cycle',
            // 斷電重開後，HGX 要開機一陣子 nvidia-smi 才看得到 8 張卡：指令本身 5 分鐘，之後節點還在 REBOOT 約 5 分鐘，要按「等待」再驗證
            onDo: () => {
              inc.flags.cycled = true; inc.flags.bootReadyAt = G.S.tick + 2; G.rebootNode(n, 2, false);  // 從按下起約 10 分鐘（2 tick）開機完成
              // 開機完成時：還沒驗證的節點若被 RESUME 清掉了 DRAIN，要重新 DRAIN，免得變成黑洞
              G.later(2, () => {
                const nd = G.node(n);
                if (G.S.incidents.includes(inc) && !inc.done.has('verify') && !nd.drain && !nd.rma) { nd.drain = true; nd.reason = `XID79 GPU${gi} 尚未驗證`; G.log(`${n} 開機完成，但還沒用 nvidia-smi 驗證 GPU 是否回來：已自動 DRAIN，避免變成黑洞節點`, 'warn'); }
              });
            },
            early: { sla: 1.2, score: 200, msg: `沒先 drain 就斷電重開：Slurm 還在把 job 派到 ${n}，上面的 job 全掛了。（系統在開機完成時，會把還沒驗證的節點自動 DRAIN，避免變成黑洞。）`, effect: () => G.failJobsOn(n, 'node power cycled') },
          },
          { id: 'verify', cmd: `ssh ${n} nvidia-smi`, kind: 'verify', needs: ['cycle'], ready: () => G.S.tick >= inc.flags.bootReadyAt, out: () => recurred() ? badOut() : smiTable(G, { pl: G.S.power.pl }), outBad: badOut,
            // 復發分支：驗證通過（8 張卡回來）之後，一部分情況 GPU 又掉出匯流排 → 保持 DRAIN，走 RMA
            onDone: () => {
              if (!inc.flags.recur || inc.flags.recurred) return;
              inc.flags.recurred = true; inc.flags.recurAt = G.S.tick + 1;   // 新的 Xid 79 出現在驗證後幾分鐘
              const x = nd(); x.fault = inc.id; x.faultKind = 'gpu';
              if (!x.drain) { x.drain = true; x.reason = `XID79 GPU${gi} 復發`; }
              G.log(`⚠ ${n} 開機後 GPU${gi} 又從 PCIe 匯流排上消失（XID 79 復發）！power cycle 只是暫時恢復。保持 DRAIN，開 RMA 換卡。`, 'bad');
              const msg = `剛剛 nvidia-smi 看起來正常，但幾分鐘後 dmesg 又出現 Xid 79：\n  ${xid79(G.fmtDmesg(inc.flags.recurAt))}\npower cycle 只是暫時恢復，這張卡很可能真的壞了。不能 RESUME，保持 DRAIN，開 RMA 換卡。`;
              return { kind: 'warn', title: '⚠ 驗證後 GPU 又掉了（XID 79 復發）', msg };
            },
            hint: () => inc.flags.cycled ? `節點剛斷電重開，還在開機中（HGX 開機到 nvidia-smi 能列出 8 張卡要一段時間）：請按「等待」，開機完成再查一次。不扣分。` : '這個錯誤就是 XID 79 的症狀（GPU 掉出匯流排），用 nvidia-smi 確認它真的不見是對的。還沒修好，所以現在看到錯誤是正常的，不扣分。' },
          {
            id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'act', needs: ['verify'], out: () => NOOUT, onDo: () => G.resumeNode(n),
            // 復發後不能放行：RESUME 會把節點放回排程，但 GPU 又壞了
            blocked: () => recurred() ? { sla: 1, score: 150, partial: true, msg: `這張 GPU 在開機後又掉出匯流排（XID 79 復發），不能 RESUME。節點的 DRAIN 被清掉了，節點又會變成「黑洞節點」。已自動幫你重新 DRAIN；請保持 DRAIN，開 RMA 換卡。`, effect: () => { G.resumeNode(n, true); const x = nd(); if (!x.rma) { x.drain = true; x.reason = `XID79 GPU${gi} 復發`; } } } : null,
            early: () => {
              const nd = G.node(n), booting = G.S.tick < nd.rebootUntil;
              return { sla: 1, score: 150, partial: true,   // 開機中／開機後沒驗證都算「還沒驗證」，同一個原因只扣一次（復發是另一個原因，走 blocked）
                msg: booting
                  ? `節點的 DRAIN 被清掉了。但節點還在開機，開機完成後 GPU 仍然是壞的，這個節點又會變成「黑洞節點」（Slurm 一直派 job 上去又失敗）。開機完成時會自動幫你重新 DRAIN；等 nvidia-smi 確認 8 張卡都回來，再 RESUME。`
                  : `節點的 DRAIN 被清掉了。但還沒用 nvidia-smi 驗證 GPU 回來，GPU 仍然是壞的，節點又會變成「黑洞節點」。已自動幫你重新 DRAIN；先驗證，再 RESUME。`,
                effect: () => { G.resumeNode(n, true); if (!booting && !nd.rma) { nd.drain = true; nd.reason = `XID79 GPU${gi} 尚未驗證`; } } };
            },
          },
          {
            // 復發分支：開機後又掉卡 → 保持 DRAIN，開 RMA 換卡
            id: 'rma', cmd: `📦 換上備品 H200 並對 ${n} GPU${gi} 開 vendor RMA`, kind: 'act', needs: [], out: () => G.S.spares.gpu > 0 ? `備品庫存 H200 SXM x${G.S.spares.gpu} → 領出 1 張，現場工程師換卡中（約 15 分鐘）。\nRMA case #NV-${100000 + inc.id * 37} 已建立，附上 nvidia-bug-report.log.gz` : `備品庫存 H200 SXM x0 → 無備品可換。\nRMA case #NV-${100000 + inc.id * 37} 已建立，${n} 維持 DRAIN 等待原廠寄件（約 2 小時）。`,
            onDo: () => { if (recurred()) G.rmaNode(n); },
            blocked: () => recurred() ? null : { sla: 0.3, score: 100, partial: true, msg: `這張卡還沒確認是硬體故障。XID 79 多數情況 power cycle 就能暫時恢復，先走 power cycle → 驗證；如果開機後又復發，才需要 RMA。這次沒有換卡，也沒有用掉備品。` },
          },
          { id: 'reset', cmd: `ssh ${n} nvidia-smi -r -i ${gi}`, kind: 'info', out: () => `Unable to determine the device handle for GPU${pciShort(gi)}.0: Unknown Error\n» GPU 已經「掉出匯流排」，驅動連 handle 都拿不到，nvidia-smi -r 不可能成功。這是可以理解的嘗試，只是花了時間（不扣 SLA）。` },
          { id: 'slurmd', cmd: `ssh ${n} systemctl restart slurmd`, kind: 'info', out: () => `（無錯誤）\n» slurmd 沒問題，問題在硬體（PCIe 鏈路），重啟 slurmd 對 XID 79 沒有幫助，只是花了時間（不扣 SLA）。` },
        ];
      },
      solution: inc => inc.flags.recurred ? ['dmesg', 'drain', 'cycle', 'verify', 'rma'] : ['dmesg', 'drain', 'cycle', 'verify', 'resume'],
      explain: inc => (inc.flags.recurred ? '【這次是復發】開機並驗證通過後，GPU 又從 PCIe 匯流排掉出去了。這代表 power cycle 只是暫時恢復，硬體很可能有問題：保持 DRAIN（不要 RESUME），開 RMA 換卡。\n\n' : '') + 'XID 79 = GPU has fallen off the bus：GPU 從 PCIe 上消失（常見原因：過熱、供電、PCIe/riser 接觸、硬體故障）。驅動已經無法和它溝通，nvidia-smi -r 這類軟體重置無效。建議流程是「先止血、再診斷」：看到 XID 79 這個節點就會變成「黑洞」（Slurm 一直派 job 上去又失敗），所以先 DRAIN，不用等診斷，DRAIN 隨時可以做、不會殺掉正在跑的 job → dmesg 確認是 XID 79 → 透過 BMC 冷開機（power cycle，不只是 reboot）→ 等節點開機完成（從斷電重開起約 10 分鐘，節點顯示 REBOOT 時按「等待」）再 nvidia-smi 驗證 → 確認 8 張卡都回來才 RESUME。要記得：power cycle 只是暫時恢復，NVIDIA 對 XID 79 的官方建議是聯絡原廠支援。如果開機後又復發，就保持 DRAIN、開 RMA 換卡。',
    },
    // ------------------------------------------------------------------ XID 94
    XID94: {
      title: n => `GPU ECC 錯誤 — ${n} 回報 uncorrectable ECC，job 被終止`,
      sev: 'warn', impact: 0.1, needsNode: true, weight: 3,
      // contained：只有「當時用到那塊記憶體的 job」失敗，節點不是黑洞，仍可繼續排程
      onset(G, inc) { inc.gpu = G.int(0, 7); G.failJobsOn(inc.node, 'GPU XID error (contained ECC)'); },
      menu: (G, inc) => eccMenu(G, inc, 94),
      solution: ['dmesg', 'remap', 'reboot', 'remap2', 'resume'],
      explain: 'XID 94 = Contained ECC error：Hopper（H100/H200）把 HBM 不可更正錯誤分成「已隔離 contained（94）」與「未隔離 uncontained（95）」。94 只影響當時用到那塊記憶體的程式，其他 job 不受影響，節點可以繼續跑到你挑的時間再處理（NVIDIA：建議在方便時 reset GPU）。ROW_REMAPPER 顯示 Pending: Yes、Remapping Failure: No，代表壞的 row 已排程替換，需要 reset GPU 才會生效（NVSwitch 系統就是重開節點）。scontrol reboot ASAP 會先 DRAIN、等節點上的 job 跑完（idle）才重開，不會殺掉 job；nextstate=DOWN 讓它開機後先不放行 → 再查一次 ROW_REMAPPER 確認 Pending: No → RESUME。（nextstate=RESUME 適合例行維護；硬體事件建議用 DOWN，驗證後再放行。）',
    },
    // ------------------------------------------------------------------ XID 95
    XID95: {
      title: n => `GPU ECC 錯誤 — ${n} 回報 uncorrectable ECC，job 被終止`,
      sev: 'crit', impact: 0.14, needsNode: true, weight: 2, prio: 2,
      onset(G, inc) { inc.gpu = G.int(0, 7); if (inc.flags.fail === undefined) inc.flags.fail = G.rand() < 0.4; G.faultNode(inc.node, inc, 'gpu'); },
      menu: (G, inc) => eccMenu(G, inc, 95),
      // 95-A：reset 後恢復；95-B：row-remap failure flag 已設（remap 的輸出會告訴你是哪一種）
      solution: inc => inc.flags.fail ? ['dmesg', 'remap', 'drain', 'fieldiag', 'rma'] : ['dmesg', 'remap', 'reboot', 'remap2', 'resume'],
      explain: inc => inc.flags.fail
        ? 'XID 95 = Uncontained ECC error：錯誤沒能被隔離，整張 GPU 上的所有程式都受影響，NVIDIA 的處置是 reset GPU（重開也沒有錯）。但這次 ROW_REMAPPER 顯示 Remapping Failure Occurred = Yes：HBM 的備用 row 已經用完，reset 也救不回來。NVIDIA 的 RMA 準則是「failure flag 已設起，並且經 Field Diagnostic 驗證」，所以流程是：保持 DRAIN（不要放回去）→ 跑 Field Diagnostic 驗證 → 換備品 GPU 並開 RMA（附 nvidia-bug-report）。沒有備品時節點只能維持 DRAIN 等原廠，所以備品數量是重要資源。'
        : 'XID 95 = Uncontained ECC error：錯誤沒能被隔離，整張 GPU 上的所有程式都受影響。NVIDIA 的處置是 reset GPU，GPU 重置前 job 無法重新啟動（HGX 整機通常用重開節點來 reset）。是否要換卡要看 ROW_REMAPPER 的 Remapping Failure flag：這次是 No，備用 row 還夠，reset 就會恢復。流程：DRAIN（止血，scontrol reboot ASAP 也會自動 DRAIN）→ dmesg／ROW_REMAPPER 診斷 → scontrol reboot ASAP nextstate=DOWN → 重開後再查 ROW_REMAPPER，確認 Pending: No、Failure: No → RESUME。如果一開始 ROW_REMAPPER 就顯示 Failure: Yes，遊戲會是另一個分支：保持 DRAIN → Field Diagnostic → RMA。',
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
          { id: 'show', cmd: `scontrol show node ${n}`, kind: 'verify', needs: ['restart'], out: () => scontrolNode(G, n, 'DOWN', `Not responding [slurm@${iso}]`), outBad: () => scontrolNode(G, n, 'DOWN+NOT_RESPONDING', `Not responding [slurm@${iso}]`), hint: 'slurmd 還沒重啟，所以節點還是 NOT_RESPONDING，這是正常的，不扣分。重啟後再看，NOT_RESPONDING 會消失（但 ReturnToService=0，狀態仍是 DOWN，要手動 RESUME）。' },
          { id: 'ping', cmd: `ping -c 3 ${n}`, kind: 'info', out: () => `PING ${n} (10.10.1.${parseInt(n.slice(3))}) 56(84) bytes of data.\n64 bytes from ${n} (10.10.1.${parseInt(n.slice(3))}): icmp_seq=1 ttl=64 time=0.112 ms\n64 bytes from ${n} (10.10.1.${parseInt(n.slice(3))}): icmp_seq=2 ttl=64 time=0.098 ms\n64 bytes from ${n} (10.10.1.${parseInt(n.slice(3))}): icmp_seq=3 ttl=64 time=0.101 ms\n\n--- ${n} ping statistics ---\n3 packets transmitted, 3 received, 0% packet loss, time 2031ms\nrtt min/avg/max/mdev = 0.098/0.103/0.112/0.006 ms` },
          { id: 'status', cmd: `ssh ${n} systemctl status slurmd`, kind: 'diag', out: () => `× slurmd.service - Slurm node daemon\n     Loaded: loaded (/usr/lib/systemd/system/slurmd.service; enabled; vendor preset: disabled)\n     Active: failed (Result: oom-kill) since ${at}; ${Math.max(1, (G.S.tick - inc.at) * 5)}min ago\n    Process: 2211 ExecStart=/usr/sbin/slurmd -D -s $SLURMD_OPTIONS (code=killed, signal=KILL)\n   Main PID: 2211 (code=killed, signal=KILL)\n        CPU: 41.233s\n\n${G.fmtJournal(inc.at)} ${n} systemd[1]: slurmd.service: A process of this unit has been killed by the OOM killer.\n${G.fmtJournal(inc.at)} ${n} systemd[1]: slurmd.service: Failed with result 'oom-kill'.` },
          { id: 'restart', cmd: `ssh ${n} systemctl restart slurmd`, kind: 'act', needs: ['status'], out: () => NOOUT, onDo: () => { inc.flags.restarted = true; }, early: { sla: 0.1, score: 30, msg: `沒先看 systemctl status 就重啟 slurmd。重啟本身低風險，已經做完了；但先看日誌才知道它為什麼死（這次是 OOM），不然下次還會再被殺。` } },
          {
            id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'act', needs: ['restart', 'show'], out: () => NOOUT,
            onDo: () => { const nd = G.node(n); nd.down = false; nd.reason = ''; nd.fault = null; nd.faultKind = null; },
            early: () => inc.flags.restarted
              ? { sla: 0.2, score: 40, msg: `沒先用 scontrol show node 確認 slurmd 已經重新註冊就 RESUME。這次剛好沒事，但 slurmd 沒起來的話，節點幾十秒後會又變回 DOWN。` }
              : { sla: 0.4, score: 80, partial: true, msg: `slurmd 還沒起來就 RESUME：slurmctld 聯絡不到節點，幾十秒後又變回 DOWN+NOT_RESPONDING。先看 systemctl status、重啟 slurmd。` },
          },
          { id: 'cycle', cmd: `ipmitool -I lanplus -H ${n}-bmc -U admin -E chassis power cycle`, kind: 'bad', cost: 2, out: () => 'Chassis Power Control: Cycle', penalty: { sla: 0.6, score: 120, msg: `ping 得到、OS 活著，只是 slurmd 被 OOM killer 殺掉。直接斷電是殺雞用牛刀：多花 10 分鐘開機，還丟掉 /tmp、dmesg 等能找原因的現場。`, effect: () => { G.rebootNode(n, 2, false); inc.flags.restarted = true; } } },
        ];
      },
      solution: ['status', 'restart', 'show', 'resume'],
      explain: 'Not responding 代表 slurmctld 聯絡不到節點上的 slurmd，不一定是機器掛了。你能 ssh 進去看 systemctl status slurmd，就代表機器是活的（ping 只是額外的參考）——這裡是 slurmd 被 OOM killer 殺掉（使用者 job 吃光記憶體時常見）。重啟 slurmd 後，用 scontrol show node 確認 NOT_RESPONDING 消失、slurmd 已經重新註冊。Slurm 預設 ReturnToService=0，節點仍停在 DOWN，要用 scontrol update State=RESUME 才會重新接 job。之後可以檢討 cgroup 記憶體限制（ConstrainRAMSpace）避免再發生。',
    },
    // ------------------------------------------------------------------ CDU
    CDU: {
      title: () => `CDU-1 二次側流量過低，冷卻液供水溫度上升`,
      sev: 'crit', impact: 0.14, needsNode: false, weight: 2, unique: true, prio: 0,
      onset(G, inc) { G.S.cool.pumpFail = true; G.log(`🔥 CDU-1 泵浦故障：照目前熱負載，預估約 ${G.coolEta() * 5} 分鐘後冷卻液超過上限、機房熱關機。這是最優先的事件！`, 'bad'); },
      // UPS 維護期間（機櫃上限降低）若維持降載，就不必再調回 700W：等維護結束遊戲會自動恢復
      waived: (G, inc) => G.S.power.capUntil > G.S.tick && G.S.power.pl <= 500 ? ['pl700'] : [],
      menu(G, inc) {
        const nodes = `gpu[01-${String(G.S.nodes.length).padStart(2, '0')}]`;
        return [
          { id: 'redfish', cmd: `curl -sk -n https://cdu-1/redfish/v1/ThermalEquipment/CDUs/1/Pumps/2 | jq '{Id, Status, PumpSpeedPercent}'`, kind: 'diag', out: () => G.S.cool.pumpFail ? `{\n  "Id": "2",\n  "Status": {\n    "State": "Enabled",\n    "Health": "Critical"\n  },\n  "PumpSpeedPercent": {\n    "Reading": 0,\n    "SpeedRPM": 0\n  }\n}` : `{\n  "Id": "2",\n  "Status": {\n    "State": "StandbySpare",\n    "Health": "OK"\n  },\n  "PumpSpeedPercent": {\n    "Reading": 0,\n    "SpeedRPM": 0\n  }\n}` },
          { id: 'sdr', cmd: `ipmitool -I lanplus -H gpu03-bmc -U admin -E sdr type Temperature`, kind: 'info', out: () => { const t = Math.round(G.S.cool.supply + 22); return `Inlet Temp       | 04h | ok  |  7.1 | 24 degrees C\nCPU1 Temp        | 0Eh | ok  |  3.1 | 61 degrees C\nCPU2 Temp        | 0Fh | ok  |  3.2 | 63 degrees C\nGPU1 Temp        | 30h | ${t > 85 ? 'cr ' : 'ok '} | 41.1 | ${t} degrees C\nGPU2 Temp        | 31h | ${t > 85 ? 'cr ' : 'ok '} | 41.2 | ${t + 1} degrees C`; } },
          { id: 'pl500', cmd: `pdsh -w ${nodes} nvidia-smi -pl 500`, kind: 'act', needs: [], out: () => G.plOut(500), onDo: () => { G.S.power.pl = 500; } },
          { id: 'pump', cmd: `🔧 通知廠務：CDU-1 切到備援 Pump 1，並更換故障的 Pump 2`, kind: 'act', needs: ['redfish'], cost: 2, out: () => `廠務值班確認：CDU-1 Pump 1 已接手（N+1 備援），Pump 2 排定更換。\n二次側流量回升中 55 → 118 LPM。`, onDo: () => { G.S.cool.pumpFail = false; } },
          {
            id: 'pl700', cmd: `pdsh -w ${nodes} nvidia-smi -pl 700`, kind: 'act', needs: ['pump', 'pl500'], out: () => G.plOut(700), onDo: () => { G.S.power.pl = 700; },
            early: () => ({ sla: 0.5, score: 150, msg: `冷卻還沒恢復就把功耗上限調回 700W：熱負載立刻回升，冷卻液溫度再往上衝。` + (G.S.power.capUntil > G.S.tick ? `而且現在是 UPS 維護期間（機櫃用電上限降到 ${G.S.power.cap} kW），調回 700W 會讓總用電超標，斷路器隨時可能跳脫；降載要維持到 UPS 維護結束。` : ''), effect: () => { G.S.cool.supply += 2; } }),
          },
          { id: 'cdurestart', cmd: `🔁 從 CDU 面板重啟整台 CDU-1`, kind: 'bad', out: () => `CDU-1 控制器重新開機中… 所有泵浦停轉 90 秒。`, penalty: { sla: 1, score: 200, msg: `重啟 CDU 會讓「所有」泵浦停轉，正在全速運算的 H200 在幾十秒內就會過熱。冷卻設備出事時先降熱負載、切備援，不要把整個迴路停掉。`, effect: () => { G.S.cool.supply += 5; } } },
          { id: 'scancelall', cmd: `scancel --state=RUNNING --partition=gpu`, kind: 'bad', out: () => NOOUT, penalty: { sla: 2.5, score: 400, msg: `為了降溫把整個 partition 的 job 全殺掉：熱負載是降了，但所有使用者的運算全部白跑。降功耗上限（nvidia-smi -pl）就能大幅減熱，還能讓 job 繼續跑。`, effect: () => G.failAllRunning('scancel by admin') } },
        ];
      },
      solution: ['redfish', 'pl500', 'pump', 'pl700'],
      onResolve(G) { G.S.cool.pumpFail = false; },
      explain: '液冷 CDU 的泵浦故障會讓流量掉、供水溫度一路上升，放著不管 GPU 會降頻、最後觸發熱保護關機——這是最危險的事件之一。正確順序：先查 CDU（Redfish ThermalEquipment）確認是哪顆泵 → 立刻用 nvidia-smi -pl 調低 GPU 功耗上限減少熱負載（job 還能繼續跑，只是稍慢）→ 請廠務切換 N+1 備援泵並更換故障泵 → 冷卻恢復（流量與溫度回穩）後才把功耗上限調回 700W；如果這時剛好有 UPS 電力維護，就維持降載到維護結束（遊戲會自動恢復）。不要重啟整台 CDU，也不要大量 scancel。處理順序上，CDU 冷卻故障是所有事件裡最優先的：放著不管，幾十分鐘內就會熱關機。',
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
          { id: 'nodechk', cmd: `ssh ${j.nodes[0]} dmesg -T | grep -iE "xid|mlx5"`, kind: 'info', out: () => NOOUT },
          { id: 'scancel', cmd: `scancel ${j.id}`, kind: 'alt', out: () => NOOUT, onDo: () => G.cancelJob(j), penalty: { sla: 0, score: 60, msg: `job 清掉了，這是很多站台的正規做法，不算錯。但使用者得自己重送；如果確定他的腳本會從 checkpoint 載入，scontrol requeue 更省事。記得通知使用者。` } },
          { id: 'scanceluser', cmd: `scancel -u ${j.user}`, kind: 'bad', out: () => NOOUT, penalty: { sla: 1.5, score: 300, msg: `scancel -u 會殺掉這個使用者「所有」的 job，包括正常在跑的。只處理有問題的那一個 job。`, effect: () => G.cancelUserJobs(j.user, j) } },
          { id: 'down', cmd: `scontrol update NodeName=${j.nodes[0]} State=DOWN Reason="hung job"`, kind: 'bad', out: () => NOOUT, penalty: { sla: 1, score: 200, msg: `把節點設 DOWN 會強制殺掉上面的 job，節點本身卻沒壞，還得再 RESUME。問題在 job（NCCL collective 卡住），不是節點。`, effect: () => { G.cancelJob(j); const nd = G.node(inc.node); nd.down = true; nd.reason = 'hung job'; G.later(3, () => { nd.down = false; nd.reason = ''; G.log(`${nd.name} 已被同事 RESUME`); }); } } },
        ];
      },
      solution: ['util', 'log', 'requeue'],
      explain: 'Job 狀態是 RUNNING 不代表它真的在算。GPU 使用率 0% 但記憶體還被佔著、log 出現 NCCL watchdog timeout，表示分散式訓練的 collective（AllReduce）卡死，常見於某個 rank 掛掉或網路抖動。這個 job 的 Requeue=1，用 scontrol requeue 會讓 Slurm 把它放回佇列（PENDING）重新排隊；至於會不會從 checkpoint 接著跑，要看使用者的腳本有沒有載入 checkpoint，Slurm 不會幫忙。如果不確定，先通知使用者，或用 scancel 取消後請他重送。NCCL timeout 也可能是某個 rank 所在的節點有問題（XID、IB），重送前可以用 dmesg 看一下，免得又排到同一個壞節點。不要用 scancel -u 或把節點設 DOWN 這種大範圍手段。',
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
          { id: 'drain', cmd: `scontrol update NodeName=${n} State=DRAIN Reason="IB mlx5_3 flapping"`, kind: 'act', needs: [], out: () => NOOUT, onDo: () => G.drainNode(n, 'IB mlx5_3 flapping', inc) },
          {
            id: 'reseat', cmd: `🔌 派現場工程師重新插拔 ${n} mlx5_3 的 OSFP 光纖模組`, kind: 'act', needs: ['drain'], cost: 2, out: () => `現場回報：${n} 背板 port 4 OSFP 模組重新插拔完成，光纖端面已清潔。`, onDo: () => { inc.flags.reseated = true; },
            early: { sla: 0.6, score: 120, msg: `節點還在接 job 就去拔線：剛派上去的 multi-node job 立刻 NCCL error 掛掉。先 DRAIN 再動實體線路。`, effect: () => G.failJobsOn(n, 'IB link pulled') },
          },
          { id: 'verify', cmd: `ssh ${n} ibstat mlx5_3 | grep -iE "state|rate"`, kind: 'verify', needs: ['reseat'], out: () => `\t\tState: Active\n\t\tPhysical state: LinkUp\n\t\tRate: 400`, outBad: () => `\t\tState: Down\n\t\tPhysical state: Polling\n\t\tRate: 10` },
          {
            id: 'resume', cmd: `scontrol update NodeName=${n} State=RESUME`, kind: 'act', needs: ['verify'], out: () => NOOUT, onDo: () => G.resumeNode(n),
            early: { sla: 0.8, score: 150, partial: true, msg: `IB 鏈路還沒恢復就 RESUME，新的 multi-node job 一上去就 NCCL timeout。`, effect: () => G.resumeNode(n, true) },
          },
          { id: 'openibd', cmd: `ssh ${n} systemctl restart openibd`, kind: 'bad', out: () => NOOUT, penalty: { sla: 0.4, score: 100, msg: `Physical state: Polling 表示實體層根本沒建立連線（線材／光模組問題），重啟驅動堆疊不會修好實體鏈路。` } },
          { id: 'perf', cmd: `ssh ${n} perfquery`, kind: 'info', out: () => `# Port counters: Lid ${40 + parseInt(n.slice(3))} port 1\nPortSelect:......................1\nCounterSelect:...................0x0000\nSymbolErrorCounter:..............42\nLinkErrorRecoveryCounter:........3\nLinkDownedCounter:...............17\nPortRcvErrors:...................0\nPortRcvRemotePhysicalErrors:.....0\nPortRcvSwitchRelayErrors:........0\nPortXmitDiscards:................0` },
        ];
      },
      solution: ['ibstat', 'drain', 'reseat', 'verify', 'resume'],
      explain: '大型訓練 job 跨節點用 NCCL over InfiniBand，任何一條 400G NDR 鏈路抖動，整個 job 的 AllReduce 都會 timeout。ibstat 的 Physical state: Polling 表示實體層沒連上（光模組、線材、端面髒污最常見），軟體重啟沒用。正確流程：先 DRAIN 止血避免新 job 進來（不用等診斷）→ ibstat 確認 → 現場重新插拔／清潔或更換光模組 → 確認 State: Active、Rate: 400 → RESUME。',
    },
    // ------------------------------------------------------------------ 電力超限
    POWER: {
      title: () => `電力告警 — UPS 維護中，機櫃電力上限降為 110 kW，目前超標`,
      sev: 'crit', impact: 0.1, needsNode: false, weight: 2, unique: true, prio: 1,
      onset(G, inc) { G.S.power.cap = 110; G.S.power.capUntil = G.S.tick + 18; },
      menu(G, inc) {
        const nodes = `gpu[01-${String(G.S.nodes.length).padStart(2, '0')}]`;
        return [
          { id: 'dcmi', cmd: `ipmitool -I lanplus -H gpu01-bmc -U admin -E dcmi power reading`, kind: 'diag', out: () => { const w = Math.round(G.nodeDraw(G.S.nodes[0]) * 1000); return `\n    Instantaneous power reading:              ${String(w).padStart(5)} Watts\n    Minimum during sampling period:            2140 Watts\n    Maximum during sampling period:           ${String(Math.max(w, 10342)).padStart(5)} Watts\n    Average power reading over sample period: ${String(Math.round(w * 0.97)).padStart(5)} Watts\n    IPMI timestamp:                           ${G.fmtCtime(G.now())}\n    Sampling period:                          00000005 Seconds.\n    Power reading state is:                   activated\n`; } },
          { id: 'pl500', cmd: `pdsh -w ${nodes} nvidia-smi -pl 500`, kind: 'act', needs: [], out: () => G.plOut(500), onDo: () => { G.S.power.pl = 500; } },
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
          { id: 'meta', cmd: 'ceph osd metadata 13 | grep -E "hostname|devices|bluestore_bdev_dev_node"', kind: 'info', out: () => `    "bluestore_bdev_dev_node": "/dev/nvme5n1",\n    "devices": "nvme5n1",\n    "hostname": "ceph-node3",` },
          { id: 'smart', cmd: 'ssh ceph-node3 smartctl -H /dev/nvme5n1', kind: 'diag', out: () => `smartctl 7.2 2020-12-30 r5155 [x86_64-linux-5.14.0-427.13.1.el9_4.x86_64] (local build)\nCopyright (C) 2002-20, Bruce Allen, Christian Franke, www.smartmontools.org\n\n=== START OF SMART DATA SECTION ===\n` + (variant === 'disk' ? `SMART overall-health self-assessment test result: FAILED!\n- NVM subsystem reliability has been degraded` : `SMART overall-health self-assessment test result: PASSED`) },
          { id: 'journal', cmd: 'ssh ceph-node3 journalctl -u ceph-osd@13 -n 3 --no-pager', kind: 'info', out: () => { const J = `${G.fmtJournal(inc.at)} ceph-node3 `; return variant === 'disk' ? J + `ceph-osd[41822]: bdev(0x55d4c8e2e000 /var/lib/ceph/osd/ceph-13/block) _aio_thread got r=-5 ((5) Input/output error)\n` + J + `ceph-osd[41822]: ./src/blk/kernel/KernelDevice.cc: 604: ceph_abort_msg("Unexpected IO error. This may suggest a hardware issue. Please check your kernel log!")\n` + J + `systemd[1]: ceph-osd@13.service: Main process exited, code=killed, status=6/ABRT` : J + `ceph-osd[41822]: tcmalloc: large alloc 8589934592 bytes == (nil)\n` + J + `kernel: Out of memory: Killed process 41822 (ceph-osd) total-vm:19873312kB\n` + J + `systemd[1]: ceph-osd@13.service: Main process exited, code=killed, status=9/KILL`; } },
          {
            id: 'restart', cmd: 'ssh ceph-node3 systemctl restart ceph-osd@13', kind: variant === 'daemon' ? 'act' : 'bad', needs: ['detail', 'smart'], out: () => NOOUT,
            onDo: () => { G.S.ceph.down = 0; },
            penalty: variant === 'disk' ? { sla: 0.8, score: 150, msg: `SMART 已經 FAILED、journal 有 I/O error：OSD 起來幾秒就因為讀寫錯誤再次 abort，造成 OSD flapping，PG 反覆 peering 讓整個叢集 I/O 卡頓。` } : null,
          },
          { id: 'verify', cmd: 'ceph -s | grep health', kind: 'verify', needs: ['restart'], out: () => '    health: HEALTH_OK', outBad: () => '    health: HEALTH_WARN' },
          {
            id: 'out', cmd: 'ceph osd out osd.13', kind: variant === 'disk' ? 'act' : 'warn', needs: ['detail', 'smart'], out: () => 'marked out osd.13. ', onDo: () => { inc.flags.out = true; if (inc.flags.outAt === undefined) inc.flags.outAt = G.S.tick; },
            penalty: variant === 'daemon' ? { sla: 0.2, score: 50, msg: `硬碟是健康的（SMART PASSED，journal 顯示是 OOM），不需要 out。out 可以還原（ceph osd in），而且 OSD 掉線超過 10 分鐘（mon_osd_down_out_interval 預設值）Ceph 本來就會自動標 out；但現在手動 out 會讓資料開始搬移（backfill），OSD 一回來又要搬回來，白白拖慢 I/O。重啟 OSD daemon 就好。` } : null,
          },
          {
            // 資料搬完（backfill）之前會回 EBUSY；官方做法是迴圈等它通過：while ! ceph osd safe-to-destroy osd.13; do sleep 10; done
            id: 'safe', cmd: 'ceph osd safe-to-destroy osd.13', kind: 'verify', needs: ['out'], ready: () => inc.flags.outAt !== undefined && G.S.tick >= inc.flags.outAt + 3,
            out: () => 'OSD(s) 13 are safe to destroy without reducing data durability.',
            outBad: () => `Error EBUSY: OSD(s) 13 have ${inc.flags.outAt === undefined ? 97 : Math.max(1, 97 - 32 * (G.S.tick - inc.flags.outAt))} pgs currently mapped to them. `,
            hint: () => inc.flags.outAt === undefined ? '還沒 out，PG 還在這顆 OSD 上，EBUSY 是正常的，不扣分。' : '資料還在搬（backfill），PG 數會慢慢減少。等幾分鐘再查一次（官方作法是重複執行直到通過），不扣分。',
          },
          {
            // 換碟用 destroy：保留 OSD ID 與 CRUSH 位置，之後在同一個 ID 重建
            id: 'destroy', cmd: 'ceph osd destroy 13', kind: variant === 'disk' ? 'act' : 'bad', needs: ['safe'], out: () => 'destroyed osd.13',
            onDo: () => { G.S.ceph.down = 0; G.S.ceph.total = 23; if (G.S.spares.disk > 0) { G.S.spares.disk--; G.later(6, () => { G.S.ceph.total = 24; G.log('ceph-node3 已換上新 NVMe，osd.13 重建完成（ceph orch daemon add osd）'); }); } },
            early: { sla: 3, score: 500, msg: `資料還沒完成搬移（safe-to-destroy 還沒通過）就 destroy：還在 degraded 的 PG 失去最後一份副本，部分物件 unfound，CephFS 上的使用者檔案讀取報錯！`, effect: () => { G.S.ceph.err = true; } },
            penalty: variant === 'daemon' ? { sla: 4, score: 600, msg: `你 destroy 了一顆「健康」的 OSD！硬碟沒壞（SMART PASSED），只是 daemon 被 OOM 殺掉。destroy 會刪掉它的 CephX 金鑰與設定資料，97 個 degraded PG 少了一份副本來源，叢集進入 HEALTH_ERR。`, effect: () => { G.S.ceph.err = true; inc.impact *= 2.5; } } : null,
          },
          {
            // 加了 --yes-i-really-mean-it（或 --force）會跳過 safe-to-destroy 安全檢查，可能永久遺失資料
            id: 'purge', cmd: 'ceph osd purge 13 --yes-i-really-mean-it', kind: 'bad', out: () => 'purged osd.13',
            penalty: variant === 'daemon'
              ? { sla: 4, score: 600, msg: `你 purge 了一顆「健康」的 OSD！硬碟沒壞（SMART PASSED），只是 daemon 被 OOM 殺掉。purge 會把它從 CRUSH map 與 auth 永久刪除，97 個 degraded PG 少了一份副本來源，叢集進入 HEALTH_ERR。`, effect: () => { G.S.ceph.err = true; inc.impact *= 2.5; } }
              : { sla: 3, score: 500, msg: `--yes-i-really-mean-it（或 --force）會「跳過」safe-to-destroy 的安全檢查，等於把保險拆掉：資料還沒搬完就刪，部分物件可能 unfound。不加旗標的 purge 會自己檢查、不安全時會停下來；換碟請用 destroy。`, effect: () => { G.S.ceph.err = true; } },
          },
        ];
      },
      solution: variant === 'daemon' ? ['detail', 'smart', 'restart', 'verify'] : ['detail', 'smart', 'out', 'safe', 'destroy'],
      onResolve(G) { G.S.ceph.down = 0; G.S.ceph.err = false; },
      explain: variant === 'daemon'
        ? 'OSD down 有兩種完全不同的原因：daemon 掛掉，或硬碟壞了。先 ceph health detail 找出是哪顆 OSD、在哪台主機，再用 smartctl 看硬碟健康。這次 SMART PASSED（journal 顯示是 OOM），硬碟沒事 → 直接 systemctl restart ceph-osd@13，再用 ceph -s 確認 HEALTH_OK。不需要對健康的 OSD 做 out（可以還原，但會引發不必要的 backfill）；destroy／purge 更是永久刪除，絕對不要。'
        : 'OSD down 有兩種完全不同的原因：daemon 掛掉，或硬碟壞了。這次 smartctl 回報 FAILED，硬碟本身在退化，重啟只會讓 OSD flapping。正確流程：ceph health detail／ceph osd metadata 找出是哪顆碟 → ceph osd out 讓資料搬到其他 OSD → 等 backfill 完成，ceph osd safe-to-destroy 通過（沒通過前會回 EBUSY，官方做法是重複執行直到成功）→ ceph osd destroy 13（保留 OSD ID 與 CRUSH 位置，換碟專用）→ 換新碟、重建 OSD。最新版 Ceph 的 destroy／purge 會先檢查 safe-to-destroy，不安全會停下來；加 --yes-i-really-mean-it（或 --force）會跳過這個安全檢查，可能永久遺失資料。較舊版本的 Ceph 指令列本身就要求帶這個旗標，看到時要知道它代表「跳過檢查」。（cephadm 環境可用 ceph orch osd rm 13 --replace。）',
    };
  }

  // ---------- 初學者輔助文字 ----------
  // why：標準流程每一步「為什麼要做」（做對時、結案時、提示時顯示）；desc：每個指令按鈕的白話說明（只描述它做什麼，不透露對錯）
  const DESC_GPU = {
    dmesg: '看節點 kernel 訊息裡的 Xid（NVIDIA 驅動錯誤碼）', remap: '查這張 GPU 的 HBM row remap 狀態（唯讀）', ecc: '查這張 GPU 的 ECC 錯誤計數（唯讀）',
    reboot: '等節點上的 job 跑完再重開，開機後維持 DOWN', remap2: '重開後再查一次 row remap 狀態（唯讀）', drain: '讓 Slurm 不再派新 job 到這台（不殺正在跑的 job）',
    fieldiag: 'NVIDIA 官方硬體診斷，約 15 分鐘', rma: '換上備品 GPU，並向原廠申請換貨', resume: '把節點放回排程，開始接新 job',
  };
  const WHY_ECC = {
    reboot: 'scontrol reboot ASAP nextstate=DOWN：先 DRAIN、等 job 跑完才重開（等於 reset GPU），開機後先不放行。',
    remap2: '重開後再查一次，確認 Pending: No、Failure: No，row remap 已經生效。',
    resume: '驗證通過，RESUME 把節點放回排程。',
  };
  const CEPH_DESC = {
    cephs: '看 Ceph 叢集整體狀態', detail: '列出每一個健康警告的細節', tree: '列出所有 OSD 與所在主機、up/down', meta: '查 osd.13 對應哪台主機、哪顆碟',
    smart: '看硬碟自我檢測的健康結果', journal: '看 osd.13 服務最後幾行 log', restart: '重新啟動 osd.13 的 daemon', verify: '只看健康狀態那一行',
    out: '把 osd.13 標成 out，資料開始搬到其他 OSD（可用 ceph osd in 還原）', safe: '檢查刪掉 osd.13 會不會降低資料安全性（唯讀）',
    destroy: '刪除 osd.13 的金鑰與資料，保留 ID 與 CRUSH 位置給新碟用', purge: '把 osd.13 從 CRUSH 與 auth 永久刪除（帶旗標會跳過安全檢查）',
  };
  const CEPH_WHY = { detail: '先找出是哪顆 OSD、在哪台主機。' };
  Object.assign(DEFS.XID79, {
    desc: {
      dmesg: '看節點 kernel 訊息裡的 Xid（NVIDIA 驅動錯誤碼）', jprev: '看「上一次開機」的 kernel log（重開機後才有意義）', sel: '讀 BMC 的硬體事件紀錄（斷電也不會消失）',
      aer: '看這次開機 kernel log 裡的 PCIe 錯誤', drain: '讓 Slurm 不再派新 job 到這台（不殺正在跑的 job）', cycle: '透過 BMC 把整台機器斷電再上電（冷開機）',
      verify: '列出節點上的 GPU 與狀態（唯讀）', resume: '把節點放回排程，開始接新 job', rma: '換上備品 GPU，並向原廠申請換貨',
      reset: '用驅動對單張 GPU 做軟體重置', slurmd: '重新啟動節點上的 Slurm daemon',
    },
    why: {
      dmesg: '先用 dmesg 確認是 Xid 79（GPU 掉出 PCIe 匯流排），留下根因證據。',
      drain: '先止血：DRAIN 讓 Slurm 不再派新 job 到壞節點，不會殺掉正在跑的 job。',
      cycle: 'GPU 掉出匯流排，驅動連不到它，軟體 reset 沒用：要透過 BMC 冷開機（power cycle）。',
      verify: '開機完成後用 nvidia-smi 確認 8 張卡都回來了，才能放行。',
      resume: '驗證通過，RESUME 把節點放回排程。',
      rma: '開機後又復發，代表硬體真的有問題：保持 DRAIN，換備品並開 RMA。',
    },
  });
  Object.assign(DEFS.XID94, { desc: DESC_GPU, why: Object.assign({
    dmesg: '看 dmesg 確認是 Xid 94（contained ECC，已被隔離）＋ Xid 63（壞 row 等待 remap）。',
    remap: '查 ROW_REMAPPER：Pending: Yes、Failure: No → 重開讓 remap 生效就好，不必換卡。',
  }, WHY_ECC) });
  Object.assign(DEFS.XID95, { desc: DESC_GPU, why: Object.assign({
    dmesg: '看 dmesg 確認是 Xid 95（uncontained ECC，整張卡上的程式都受影響）。',
    remap: '查 ROW_REMAPPER：Failure: No 代表 reset 救得回來；Failure: Yes 代表備用 row 用完，要走 RMA。',
    drain: '止血：Failure: Yes 的卡不能再接 job，保持 DRAIN 直到換卡。',
    fieldiag: 'NVIDIA 的 RMA 準則：row-remap failure 要先用 Field Diagnostic 驗證，原廠才會收。',
    rma: 'Field Diagnostic 驗證失敗：換上備品並開 RMA（附 nvidia-bug-report）。',
  }, WHY_ECC) });
  Object.assign(DEFS.SLURMD, {
    desc: { sinfo: '列出被標成 DOWN／DRAIN 的節點與原因', show: '看 Slurm 眼中這個節點的詳細狀態', ping: '測試網路通不通', status: '看節點上 slurmd 服務的狀態與最後的 log', restart: '重新啟動節點上的 slurmd', resume: '把節點放回排程，開始接新 job', cycle: '透過 BMC 把整台機器斷電再上電' },
    why: {
      status: 'Not responding 先 ssh 進去看 slurmd：機器活著，slurmd 是被 OOM killer 殺掉的。',
      restart: '把 slurmd 重新啟動，讓它重新向 slurmctld 註冊。',
      show: '用 scontrol show node 確認 NOT_RESPONDING 消失、slurmd 已經重新註冊。',
      resume: 'ReturnToService=0，節點還停在 DOWN，要手動 RESUME 才會接 job。',
    },
  });
  Object.assign(DEFS.CDU, {
    desc: { redfish: '用 Redfish API 讀 CDU 泵浦 2 的狀態', sdr: '讀一台 GPU 節點的溫度感測器', pl500: '把所有 GPU 的功耗上限降到 500W', pump: '請廠務切換泵浦', pl700: '把所有 GPU 的功耗上限調回 700W', cdurestart: '從面板重開整台 CDU', scancelall: '取消 gpu partition 上所有執行中的 job' },
    why: {
      redfish: '先查 CDU，確認是哪顆泵浦故障。',
      pl500: '止血：調低 GPU 功耗上限，立刻減少熱負載，job 還能繼續跑。',
      pump: '請廠務切到 N+1 備援泵、換掉故障泵，讓冷卻恢復。',
      pl700: '冷卻恢復後，才把功耗上限調回 700W。',
    },
  });
  Object.assign(DEFS.CEPH_DAEMON, { desc: CEPH_DESC, why: Object.assign({
    smart: '看硬碟健康：PASSED 代表硬碟沒壞，問題在 daemon（journal 顯示 OOM）。',
    restart: '硬碟沒壞，重啟 OSD daemon 就好。',
    verify: '確認 Ceph 回到 HEALTH_OK。',
  }, CEPH_WHY) });
  Object.assign(DEFS.CEPH_DISK, { desc: CEPH_DESC, why: Object.assign({
    smart: '看硬碟健康：FAILED 代表硬碟本身在退化，重啟沒用。',
    out: 'ceph osd out：讓資料開始搬到其他 OSD（backfill）。',
    safe: '等 backfill 完成，safe-to-destroy 通過才能刪（EBUSY 就按「等待」再查）。',
    destroy: 'destroy 保留 OSD ID 與 CRUSH 位置，換新碟後在同一個 ID 重建。',
  }, CEPH_WHY) });
  Object.assign(DEFS.HUNG, {
    desc: { squeue: '看這個 job 的狀態與節點', util: '看節點上每張 GPU 的使用率與記憶體', log: '看 job 輸出檔最後幾行', showjob: '看這個 job 的詳細設定', requeue: '把 job 放回佇列重新排隊', nodechk: '看節點 kernel 訊息裡的 GPU／網卡錯誤', scancel: '取消這個 job', scanceluser: '取消這個使用者的所有 job', down: '把節點設成 DOWN' },
    why: {
      util: 'GPU 使用率 0% 但記憶體還被佔著：job 是 RUNNING，但沒在算。',
      log: '看 job log：NCCL watchdog timeout，分散式訓練的 collective 卡死了。',
      requeue: 'Requeue=1：scontrol requeue 把這個 job 放回佇列重新排隊，不影響其他 job。',
    },
  });
  Object.assign(DEFS.IB, {
    desc: { ibstat: '看這張 IB 網卡的連線狀態', drain: '讓 Slurm 不再派新 job 到這台（不殺正在跑的 job）', reseat: '請現場重新插拔光纖模組', verify: '只看 IB 連線狀態與速率', resume: '把節點放回排程，開始接新 job', openibd: '重新啟動 IB 驅動堆疊', perf: '讀 IB 埠的錯誤計數器' },
    why: {
      ibstat: 'ibstat 看實體層：Physical state: Polling 表示線材／光模組問題。',
      drain: '止血：不再派新的 multi-node job 到這台。',
      reseat: '實體層問題，軟體重啟沒用：請現場重新插拔、清潔光模組。',
      verify: '確認 State: Active、Rate: 400，鏈路恢復。',
      resume: '鏈路恢復，RESUME 把節點放回排程。',
    },
  });
  Object.assign(DEFS.POWER, {
    desc: { dcmi: '讀節點目前的實際耗電', pl500: '把所有 GPU 的功耗上限降到 500W', poweroff: '透過 BMC 把 gpu01 斷電', ctld: '重新啟動 Slurm 控制器', sinfo: '列出每個節點的狀態' },
    why: {
      dcmi: '先讀節點實際耗電，確認超標多少。',
      pl500: '降低 GPU 功耗上限，整體用電降到上限以下，job 還能繼續跑。',
    },
  });

  window.HPC_INCIDENTS = DEFS;
})();
