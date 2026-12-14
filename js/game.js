/* HPC On-Call Sim — 遊戲引擎與介面（純 vanilla JS，無外部相依） */
(function () {
  'use strict';
  const DEFS = window.HPC_INCIDENTS, GUIDE = window.HPC_GUIDE || {}, CMDS = window.HPC_CMDS || [];
  const NODE_COUNT = 12, TICK_MIN = 5, LEVEL_TICKS = 24;
  const SHIFT_TICKS = 120; // 22:00 → 08:00
  const SLA_MIN = 90, THERMAL_MAX = 45, FAIL_NODES_MAX = 6, BASE_CAP = 130;
  const BEST_KEY = 'hpc-oncall-sim:best';
  const T0 = Date.UTC(2026, 10, 30, 22, 0, 0); // 值班開始 22:00（台北時間）
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const USERS = ['alice', 'bob', 'chen', 'dai', 'eve', 'frank'];
  const JOBNAMES = ['llama-ft', 'sd-train', 'md-sim', 'wrf-ens', 'bert-pt', 'vasp-relax', 'moe-pt', 'cfd-les'];
  const $ = s => document.querySelector(s);
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const p2 = n => String(n).padStart(2, '0');

  // ---------- 可重現亂數 ----------
  function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  const params = new URLSearchParams(location.search);
  let rand = mulberry32(Number(params.get('seed')) || (Date.now() & 0xffffffff));

  let S = null, autoSpawn = true, selected = null, timers = [];

  // ---------- 遊戲 API（事件定義透過 G 操作狀態） ----------
  const G = {
    get S() { return S; },
    rand: () => rand(),
    int: (a, b) => a + Math.floor(rand() * (b - a + 1)),
    pick: arr => arr[Math.floor(rand() * arr.length)],
    // 不帶 t＝「現在」：加上還沒湊滿一個 tick 的半格（2.5 分鐘），終端機輸出的時間戳才會跟著唯讀指令走
    date: t => { const tt = t === undefined ? S.tick : t; return new Date(T0 + tt * TICK_MIN * 60000 + (tt * 7919 % 60) * 1000 + (t === undefined ? S.half * 150000 : 0)); },
    now() { return G.date(); },
    fmtCtime(d) { if (typeof d === 'number') d = G.date(d); return `${DOW[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} ${d.getUTCFullYear()}`; },
    fmtDmesg: t => G.fmtCtime(G.date(t)),
    fmtIso(t) { const d = G.date(t); return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`; },
    fmtSys(t) { const d = G.date(t); return `${DOW[d.getUTCDay()]} ${G.fmtIso(t).replace('T', ' ')} CST`; },
    fmtJournal(t) { const d = G.date(t); return `${MON[d.getUTCMonth()]} ${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`; },
    hms(sec) { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60; return `${h}:${p2(m)}:${p2(s)}`; },
    node: name => S.nodes.find(n => n.name === name),
    nodelist(names) {
      const nums = names.map(n => parseInt(n.slice(3))).sort((a, b) => a - b);
      if (nums.length === 1) return 'gpu' + p2(nums[0]);
      const parts = []; let st = nums[0], pv = nums[0];
      for (let i = 1; i <= nums.length; i++) { if (nums[i] === pv + 1) { pv = nums[i]; continue; } parts.push(st === pv ? p2(st) : `${p2(st)}-${p2(pv)}`); st = pv = nums[i]; }
      return `gpu[${parts.join(',')}]`;
    },
    slurmState(nd) {
      if (S.tick < nd.rebootUntil) return 'REBOOT';
      if (nd.down) return 'DOWN';
      if (nd.drain) return nd.jobId ? 'DRNG' : 'DRAIN';
      return nd.jobId ? 'ALLOC' : 'IDLE';
    },
    nodeDraw(nd) {
      if (S.tick < nd.rebootUntil) return 1.5;
      const j = nd.jobId && S.jobs.running.find(x => x.id === nd.jobId);
      if (j && !j.hung) return 2.2 + 8 * S.power.pl / 700;
      if (j && j.hung) return 3.4;
      return nd.down ? 1.2 : 2.2;
    },
    totalDraw: () => S.nodes.reduce((a, n) => a + G.nodeDraw(n), 0),
    later(ticks, fn) { timers.push({ at: S.tick + ticks, fn }); },
    log(msg, cls) { S.log.unshift({ t: S.tick, msg, cls: cls || '' }); if (S.log.length > 60) S.log.pop(); },
    penalize(p) {
      if (!p) return;
      S.sla = Math.max(0, S.sla - (p.sla || 0)); S.score -= (p.score || 0); S.penalties++;
      if (p.msg) G.log(`扣分：${p.msg}`, 'bad');
    },
    // --- 節點操作 ---
    faultNode(name, inc, kind) { const nd = G.node(name); nd.fault = inc.id; nd.faultKind = kind; G.failJobsOn(name, kind === 'ib' ? 'NCCL error (IB link down)' : 'GPU XID error'); },
    // inc：設 DRAIN 的事件。事件已經驗證並 RESUME 過，就不再 DRAIN（避免結案後留下沒人能 RESUME 的孤兒 DRAIN）
    drainNode(name, reason, inc) {
      const nd = G.node(name);
      if (inc && inc.done.has('resume') && !nd.fault) { G.log(`${name} 已經驗證並 RESUME，不再 DRAIN（沒有理由把好的節點拉下來）`); return; }
      nd.drain = true; nd.reason = reason; nd.drainBy = inc ? inc.id : null;
    },
    resumeNode(name, keepFault) { const nd = G.node(name); nd.drain = false; nd.down = false; nd.reason = ''; nd.rebootReq = null; if (!keepFault) { nd.fault = null; nd.faultKind = null; nd.blackhole = 0; } },
    rebootNode(name, ticks, resumeAfter) {
      const nd = G.node(name); G.failJobsOn(name, 'node rebooted');
      nd.rebootUntil = S.tick + ticks;
      if (resumeAfter) G.later(ticks, () => { if (!nd.rma) { nd.drain = false; nd.reason = ''; } G.log(`${name} 重開機完成${resumeAfter ? '，已自動 RESUME' : ''}`); });
    },
    // scontrol reboot ASAP：立刻加 DRAIN，等節點上的 job 跑完（idle）才重開；nextstate=DOWN 開機後維持 DOWN，要驗證後再 RESUME。
    rebootASAP(name, ticks, next, onBooted) {
      const nd = G.node(name);
      nd.drain = true; nd.reason = 'Reboot ASAP'; nd.rebootReq = { ticks, next, onBooted };
      G.log(`${name}：scontrol reboot ASAP 已受理。先 DRAIN（不再派新 job），等上面的 job 跑完才會重開。`);
      startPendingReboot(nd);
    },
    // 冷卻失效時，依目前熱負載估算還剩幾個 tick 會到熱保護上限（沒故障回 null）
    coolEta() {
      if (!S.cool.pumpFail) return null;
      const slope = Math.max(0.15, (G.totalDraw() - 85) / 20);
      return Math.max(0, Math.ceil((THERMAL_MAX - S.cool.supply) / slope));
    },
    rmaNode(name) {
      const nd = G.node(name); nd.drain = true; nd.rma = true; nd.reason = 'RMA';
      const back = () => { nd.rma = false; nd.down = false; nd.drain = false; nd.reason = ''; nd.fault = null; nd.faultKind = null; };
      if (S.spares.gpu > 0) { S.spares.gpu--; nd.rebootUntil = S.tick + 3; G.later(3, () => { back(); G.log(`${name} 換卡完成：nvidia-smi 8 張 H200 正常，已 RESUME`, 'good'); }); }
      else { G.later(24, () => { back(); S.spares.gpu++; G.log(`原廠 RMA 回件：${name} 換卡完成並 RESUME，另補 1 張備品`, 'good'); }); }
    },
    otherReasons(except) { return S.nodes.filter(n => n.name !== except && (n.drain || n.down) && n.reason).map(n => `\n${(n.reason + ' '.repeat(21)).slice(0, 21)}root      ${G.fmtIso(S.tick)} ${n.name}`).join(''); },
    plOut(w) { const from = S.power.pl; return S.nodes.slice(0, 2).map(n => [0, 1].map(i => `${n.name}: Power limit for GPU 00000000:${['18', '2A'][i]}:00.0 was set to ${w}.00 W from ${from}.00 W.`).join('\n')).join('\n') + `\n… (${S.nodes.length} nodes × 8 GPUs)\n${S.nodes[0].name}: All done.`; },
    osdTree(downId) {
      let s = 'ID  CLASS  WEIGHT    TYPE NAME            STATUS  REWEIGHT  PRI-AFF\n-1         83.83416  root default\n';
      for (let h = 0; h < 3; h++) {
        s += `-${3 + h * 2}         27.94472      host ceph-node${h + 1}\n`;
        for (let k = 0; k < 8; k++) { const id = h * 8 + k; const dn = id === downId && S.ceph.down; s += `${String(id).padStart(2)}    ssd   3.49309          osd.${id}${' '.repeat(id < 10 ? 13 : 12)}${dn ? 'down' : '  up'}   1.00000  1.00000\n`; }
      }
      return s.trimEnd();
    },
    // --- Job 操作 ---
    releaseJob(j) { j.nodes.forEach(nm => { const nd = G.node(nm); if (nd.jobId === j.id) nd.jobId = null; }); S.jobs.running = S.jobs.running.filter(x => x !== j); },
    failJobsOn(name, why, quiet) {
      const nd = G.node(name); if (!nd || !nd.jobId) return;
      const j = S.jobs.running.find(x => x.id === nd.jobId); if (!j) { nd.jobId = null; return; }
      G.releaseJob(j); S.jobs.failed++; S.score -= j.n * 25;
      if (!quiet) G.log(`Job ${j.id}（${j.user}/${j.name}，${j.n} 節點）失敗：${why}`, 'bad');
      j.hung = false; j.elapsed = 0; j.nodes = []; S.jobs.pending.push(j); // 使用者重送
      const hi = S.incidents.find(i => i.type === 'HUNG' && i.jobRef === j); if (hi) G.resolve(hi, 'auto');
    },
    failAllRunning(why) { S.jobs.running.slice().forEach(j => G.failJobsOn(j.nodes[0], why)); },
    pickHealthyJob() { const c = S.jobs.running.filter(j => !j.hung && j.n >= 2); return c.length ? G.pick(c) : null; },
    // job 已經不在 running（被取消／已結束）就什麼都不做，避免把已取消的 job「復活」、清掉 j.nodes 之後讓其他指令當掉
    requeueJob(j) { if (!S.jobs.running.includes(j)) { G.log(`Job ${j.id} 已經不在執行中，scontrol requeue 沒有作用`); return; } G.releaseJob(j); j.hung = false; j.nodes = []; S.jobs.pending.unshift(j); G.log(`Job ${j.id} 已 requeue，放回佇列重新排隊（會不會從 checkpoint 續跑，要看使用者的腳本）`, 'good'); },
    cancelJob(j) { if (!S.jobs.running.includes(j)) return; G.releaseJob(j); S.jobs.cancelled++; G.log(`Job ${j.id} 已取消`); },
    cancelUserJobs(user) { S.jobs.running.filter(x => x.user === user).forEach(x => G.cancelJob(x)); S.jobs.pending = S.jobs.pending.filter(x => x.user !== user); },
    resolve(inc, how) { resolveIncident(inc, how); },
  };

  // ---------- 初始化 ----------
  function newState() {
    timers = []; selected = null;
    S = {
      tick: 0, half: 0, level: 1, score: 0, sla: 100, over: false, reason: '', started: true,
      nodes: Array.from({ length: NODE_COUNT }, (_, i) => ({ name: 'gpu' + p2(i + 1), drain: false, down: false, rebootUntil: 0, fault: null, faultKind: null, jobId: null, reason: '', rma: false })),
      jobs: { running: [], pending: [], nextId: 48201, done: 0, failed: 0, cancelled: 0 },
      power: { cap: BASE_CAP, pl: 700, capUntil: 0 },
      cool: { supply: 32.4, flow: 120, dp: 1.1, pumpFail: false, warnLv: 0 },
      ceph: { down: 0, total: 24, err: false },
      spares: { gpu: 1, disk: 1 },
      incidents: [], nextInc: 1, resolved: 0, penalties: 0, log: [], term: [], feedback: null,
    };
    for (let i = 0; i < 9; i++) newJob();
    schedule(true);
    S.jobs.running.forEach(j => { j.elapsed = G.int(0, Math.floor(j.dur / 2)); });
    for (let i = 0; i < 3; i++) newJob();
    G.log('接班：12 台 HGX H200（96 GPU）、Slurm 23.11、Ceph 24 OSD、CDU-1 液冷。祝你今晚平安。', 'good');
  }
  function newJob() {
    const r = rand(), n = r < 0.4 ? 1 : r < 0.72 ? 2 : r < 0.93 ? 3 : 4;
    S.jobs.pending.push({ id: S.jobs.nextId++, user: G.pick(USERS), name: G.pick(JOBNAMES), n, dur: G.int(10, 40), elapsed: 0, nodes: [], hung: false });
  }
  function startPendingReboot(nd) {
    const r = nd.rebootReq;
    if (!r || nd.jobId || S.tick < nd.rebootUntil) return;
    nd.rebootReq = null; nd.rebootUntil = S.tick + r.ticks;
    G.log(`${nd.name} 已經閒置，開始重開機`);
    G.later(r.ticks, () => {
      if (r.next === 'DOWN') { nd.drain = false; nd.down = true; nd.reason = 'Reboot ASAP (nextstate=DOWN)'; } else { nd.drain = false; nd.reason = ''; }
      r.onBooted && r.onBooted();
      G.log(`${nd.name} 重開機完成${r.next === 'DOWN' ? '，狀態維持 DOWN：驗證沒問題再 RESUME' : ''}`);
    });
  }
  function schedulable(nd) { return !nd.drain && !nd.down && S.tick >= nd.rebootUntil && !nd.jobId && !nd.failedNow; }
  function schedule(initial) {
    let guard = 0;
    while (S.jobs.pending.length && guard++ < 30) {
      const free = S.nodes.filter(schedulable);
      const idx = S.jobs.pending.findIndex(j => j.n <= free.length); // 簡化的 backfill
      if (idx < 0) break;
      const j = S.jobs.pending.splice(idx, 1)[0];
      const picked = free.slice(0, j.n);
      j.nodes = picked.map(n => n.name); j.hung = false;
      picked.forEach(n => n.jobId = j.id);
      S.jobs.running.push(j);
      const bad = picked.find(n => n.fault && (n.faultKind === 'gpu' || n.faultKind === 'ib'));
      if (bad && !initial) {
        picked.forEach(n => n.failedNow = true);
        bad.blackhole = (bad.blackhole || 0) + 1;
        const first = bad.blackhole === 1 || bad.blackhole % 6 === 0;
        G.failJobsOn(bad.name, '', true);
        if (first) G.log(`⚠ ${bad.name} 變成「黑洞節點」：Slurm 一直把 job 派上去又立刻失敗（已累計 ${bad.blackhole} 個）。快 DRAIN！`, 'bad');
        S.sla = Math.max(0, S.sla - 0.1);
      }
    }
  }

  // ---------- 時間推進 ----------
  // 唯讀指令（診斷／參考／驗證）只花半個 tick（約 2.5 分鐘）；時間以「半 tick」為單位累計，累積滿 1 tick 才跑一次模擬。
  // S.tick 維持整數（所有以 tick 計的期限、比較都不用改），S.half 是還沒湊滿一個 tick 的半 tick 數（0 或 1）。
  const HALF_TICK_KINDS = ['diag', 'info', 'verify'];
  function advanceHalves(h) {
    S.half += h;
    while (S.half >= 2 && !S.over) { S.half -= 2; step(); }
    render();
  }
  function advance(ticks) { advanceHalves(Math.round(ticks * 2)); }
  const actionHalves = a => a.cost ? a.cost * 2 : (HALF_TICK_KINDS.includes(a.kind) ? 1 : 2);
  function step() {
    S.tick++;
    const lv = 1 + Math.floor(S.tick / LEVEL_TICKS);
    if (lv > S.level) { S.level = lv; G.log(`⚠ 難度提升到 Lv.${lv}：事件會更頻繁、可能同時發生多起`, 'warn'); }
    S.nodes.forEach(n => n.failedNow = false);
    // 定時器
    const due = timers.filter(t => t.at <= S.tick); timers = timers.filter(t => t.at > S.tick); due.forEach(t => t.fn());
    // 電力上限事件結束
    if (S.power.capUntil && S.tick >= S.power.capUntil) {
      S.power.capUntil = 0; S.power.cap = BASE_CAP; G.log('設施通知：UPS 維護完成，電力上限恢復 130 kW', 'good');
      if (S.power.pl !== 700 && !S.cool.pumpFail && !S.incidents.some(i => i.type === 'CDU')) { S.power.pl = 700; G.log('已執行 pdsh -w gpu[01-12] nvidia-smi -pl 700（功耗上限恢復）'); }
    }
    // Job 進度與產出
    const plf = S.power.pl >= 700 ? 1 : 0.86;
    S.jobs.running.slice().forEach(j => {
      if (j.hung) return;
      j.elapsed++; S.score += Math.round(j.n * 8 * plf);
      if (j.elapsed >= j.dur) { G.releaseJob(j); S.jobs.done++; S.score += j.n * 20; }
    });
    if (S.jobs.pending.length < 7 && rand() < 0.55) newJob();
    if (S.jobs.pending.length < 3) newJob();
    S.nodes.forEach(startPendingReboot);
    schedule();
    // 環境：電力
    const draw = G.totalDraw();
    if (S.power.capUntil && draw > S.power.cap && rand() < 0.25) {
      const victims = S.nodes.filter(n => n.jobId && S.tick >= n.rebootUntil).slice(0, 3);
      victims.forEach(n => G.rebootNode(n.name, 6, false));
      S.sla = Math.max(0, S.sla - 2.5);
      G.log(`💥 斷路器跳脫！${victims.map(v => v.name).join(', ') || '(無)'} 斷電，SLA -2.5%`, 'bad');
    }
    // 環境：冷卻
    const c = S.cool;
    if (c.pumpFail) { c.flow = 55; c.dp = 0.6; c.supply += Math.max(0.15, (draw - 85) / 20); }
    else { c.flow = 118 + G.int(0, 4); c.dp = 1.1; const target = 32 + Math.max(0, draw - 60) / 60; c.supply += (target - c.supply) * 0.35; }
    if (c.supply < 36) c.warnLv = 0;
    [38, 41, 43].forEach(lv => { if (c.pumpFail && c.supply >= lv && c.warnLv < lv) { c.warnLv = lv; G.log(`🔥 冷卻液供水 ${c.supply.toFixed(1)}°C（≥ ${lv}°C）！預估約 ${G.coolEta() * TICK_MIN} 分鐘後熱關機，CDU 事件請優先處理`, 'bad'); } });
    // 事件持續造成 SLA 損失
    const mult = 1 + 0.1 * (S.level - 1);
    S.incidents.forEach(i => { S.sla = Math.max(0, S.sla - i.impact * mult); });
    if (!S.incidents.length) S.sla = Math.min(100, S.sla + 0.1); // 滾動 SLA：平安時慢慢回升
    if (S.tick === SHIFT_TICKS) { S.score += 2000; S.shiftDone = true; G.log('🌅 08:00 交班時間到！平安撐過夜班 +2000 分。接下來是無盡模式，看你能撐多久。', 'good'); }
    // 隨機事件
    if (autoSpawn) {
      const maxC = Math.min(4, S.level + 1);
      const p = Math.min(0.35, 0.05 + 0.025 * (S.level - 1));
      if (S.tutorial && !S.tutDone) {   // 新手模式：第 3 個 tick 固定出 XID79（之前不出其他事件）
        if (S.tick >= 3) { S.tutDone = true; const i = spawn('XID79', undefined, { recur: false }, true); if (i) G.log('🎓 新手模式：第一個事件固定是 XID 79，指令照順序排列。每做對一步，下方會告訴你為什麼、下一步是哪一類；卡住就按「💡 提示」。', 'good'); }
      }
      else if (S.tick === 3 && !S.incidents.length) spawnRandom();
      else if (S.incidents.length < maxC && rand() < p) spawnRandom();
    }
    checkOver();
  }
  function unavailableNodes() { return S.nodes.filter(n => n.down || n.rma || (n.fault && !n.drain)).length; }
  function checkOver() {
    if (S.over) return;
    let r = '';
    if (S.cool.supply >= THERMAL_MAX) r = `冷卻液供水溫度 ${S.cool.supply.toFixed(1)}°C 超過 ${THERMAL_MAX}°C，GPU 觸發熱保護，整個機房緊急關機。`;
    else if (S.sla < SLA_MIN) r = `SLA 跌破 ${SLA_MIN}%（${S.sla.toFixed(2)}%），客戶升級投訴，你被叫進主管辦公室。`;
    else if (unavailableNodes() >= FAIL_NODES_MAX) r = `同時有 ${unavailableNodes()} 台節點故障／離線（≥ ${FAIL_NODES_MAX}），叢集失去服務能力。`;
    if (r) gameOver(r);
  }
  function gameOver(reason) {
    S.over = true; S.reason = reason;
    S.overSol = S.incidents.map(i => ({ title: `#${i.id} ${i.title}`, steps: solSteps(i) }));
    const best = loadBest();
    S.newBest = !best || S.score > best.score;
    if (S.newBest) { try { localStorage.setItem(BEST_KEY, JSON.stringify({ score: S.score, ticks: S.tick, level: S.level, resolved: S.resolved })); } catch (e) { /* 無痕模式／配額滿／被封鎖：存不了最高分也要能顯示結束畫面 */ } }
  }
  function loadBest() {
    try {
      const b = JSON.parse(localStorage.getItem(BEST_KEY));
      // 格式不對（被改壞、舊版殘留）就當作沒有紀錄，避免畫面出現 undefined／NaN
      return b && typeof b === 'object' && ['score', 'ticks', 'resolved'].every(k => Number.isFinite(b[k])) ? b : null;
    } catch (e) { return null; }
  }

  // ---------- 事件 ----------
  function eligibleTypes() {
    return Object.keys(DEFS).filter(t => {
      const d = DEFS[t];
      if (d.unique === true && S.incidents.some(i => i.type === t)) return false;
      if (d.unique === 'ceph' && (S.incidents.some(i => DEFS[i.type].unique === 'ceph') || S.ceph.total < 24)) return false;
      if (t === 'CDU' && S.cool.pumpFail) return false;
      if (t === 'POWER' && (S.power.capUntil || S.power.pl < 700)) return false;
      if (d.needsJob && !G.pickHealthyJob()) return false;
      if (d.needsNode && !candidateNodes().length) return false;
      return true;
    });
  }
  function candidateNodes() { return S.nodes.filter(n => !n.fault && !n.down && !n.rma && !n.drain && S.tick >= n.rebootUntil); }
  function spawnRandom() {
    const types = eligibleTypes(); if (!types.length) return null;
    const tot = types.reduce((a, t) => a + DEFS[t].weight, 0); let r = rand() * tot;
    for (const t of types) { r -= DEFS[t].weight; if (r <= 0) return spawn(t); }
    return spawn(types[types.length - 1]);
  }
  function spawn(type, nodeName, flags, ordered) {
    const d = DEFS[type]; if (!d) throw new Error('unknown incident ' + type);
    const inc = { id: S.nextInc++, type, at: S.tick, flags: Object.assign({}, flags), done: new Set(), tried: new Set(), penalized: new Set(), status: {}, impact: d.impact, sev: d.sev };
    if (d.needsNode) {
      const c = candidateNodes(); if (!c.length) return null;
      const busy = c.filter(n => n.jobId);
      inc.node = nodeName || (busy.length ? G.pick(busy) : G.pick(c)).name;
    }
    if (d.needsJob && !G.pickHealthyJob()) return null;
    d.onset(G, inc);
    inc.title = d.title(inc.node, inc);
    const menu = d.menu(G, inc);
    const wm = typeof d.why === 'function' ? d.why(inc) : (d.why || {});
    menu.forEach(a => { const w = wm[a.id] || {}; a.why = w.why || ''; a.look = w.look || ''; a.desc = (d.desc || {})[a.id] || ''; a.ref = ((GUIDE.ref || {})[type] || {})[a.id] || ''; });
    inc.actions = ordered ? menu : shuffle(menu);   // 新手模式第一關：照定義順序，不打亂
    S.incidents.push(inc);
    if (!selected || !S.incidents.includes(selected)) selected = inc;
    G.log(`🚨 新事件 #${inc.id}：${inc.title}`, 'warn');
    if (S.incidents.length > 1) G.log(`⚠ 現在同時有 ${S.incidents.length} 件事：先處理會損壞設備、或造成大範圍停機的（🔥 CDU 冷卻、⚡ 電力），再處理單一節點的問題。事件清單已照優先度排序。`, 'warn');
    return inc;
  }
  function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  const GENERIC_EARLY = { sla: 0.4, score: 80, msg: '前置條件（診斷／前一個處理步驟）還沒完成，建議先查清楚根因再處理。' };
  const DEFAULT_HINT = '還沒修好，所以現在看到的是故障狀態（這一步不扣分，等前面的步驟做完再來確認）。';
  const solOf = inc => { const s = DEFS[inc.type].solution; return typeof s === 'function' ? s(inc) : s; };
  const prioOf = inc => DEFS[inc.type].prio === undefined ? 3 : DEFS[inc.type].prio;
  // ---------- 初學者輔助：進度、步驟類別、下一步提示 ----------
  const actOf = (inc, id) => inc.actions.find(a => a.id === id);
  const waivedOf = inc => (DEFS[inc.type].waived ? DEFS[inc.type].waived(G, inc) : []).concat(inc.done.has('resume') ? ['drain'] : []);
  function progressOf(inc) { const sol = solOf(inc), w = waivedOf(inc); return { done: sol.filter(id => inc.done.has(id) || w.includes(id)).length, total: sol.length }; }
  // 類別只給方向（蒐證／止血／修復／驗證／放行），不給指令
  function catOf(a) {
    if (a.id === 'drain' || a.id === 'pl500') return '止血';
    if (a.id === 'resume' || a.id === 'pl700') return '放行';
    return a.kind === 'diag' ? '蒐證' : a.kind === 'verify' ? '驗證' : '修復';
  }
  function nextStepOf(inc) { const w = waivedOf(inc); const id = solOf(inc).find(x => !inc.done.has(x) && !w.includes(x)); return id ? actOf(inc, id) : null; }
  function nextText(inc) {
    const nx = nextStepOf(inc); if (!nx) return '';
    const wait = nx.kind === 'verify' && nx.ready && !nx.ready() ? '（現在還沒生效：請按「等待」讓時間過去，再查一次）' : '';
    return `下一步：${catOf(nx)}${wait}`;
  }
  const HINT_COST = 20;
  function showHint(inc) {
    const nx = nextStepOf(inc); if (!nx) return;
    inc.hinted = inc.hinted || new Set();
    const fresh = !inc.hinted.has(nx.id); if (fresh) { inc.hinted.add(nx.id); S.score -= HINT_COST; }
    const wait = nx.kind === 'verify' && nx.ready && !nx.ready() ? ' 這一步要等前面的動作生效，請按「等待」再查。' : '';
    S.feedback = { kind: 'hint', title: `💡 提示：下一步是「${catOf(nx)}」`, msg: `${nx.why || nx.desc}${wait}${nx.desc && nx.why ? `\n（找這種指令：${nx.desc}）` : ''}`, ref: nx.ref, delta: fresh ? { score: -HINT_COST } : null };
    render();
  }
  const solSteps = inc => solOf(inc).map(id => { const a = actOf(inc, id); return { cmd: a.cmd, why: a.why || '', look: a.look || '', ref: a.ref || '' }; });

  // 指令一律「真的執行」，終端機輸出與狀態一致；順序不佳只是額外扣分。
  //   act：needs 未完成 → 照樣套用 onDo，另外扣分一次並套用 early.effect；early.partial = true 的指令（例如 RESUME）
  //        代表「放行了但其實沒修好」，只套用 early.effect、不記為完成，驗證後要再做一次。
  //   同一個原因（同一事件、同一指令）只扣一次，重複點擊不會再扣。
  function runAction(inc, a) {
    if (S.over || !S.incidents.includes(inc)) return;
    const d = DEFS[inc.type], sol = solOf(inc);
    const needsMet = (a.needs || []).every(id => inc.done.has(id));
    const inSol = sol.includes(a.id);
    let out = '', note = null, st = 'ok';
    const sla0 = S.sla, score0 = S.score;
    const once = (key, p, eff) => { if (inc.penalized.has(key)) return false; inc.penalized.add(key); G.penalize(p); eff && eff(); inc.mistakes = (inc.mistakes || 0) + 1; return true; };
    // 重複點同一個原因：不再扣分，但仍然顯示「為什麼不行」，不只說「已經扣過分」
    const REPEAT = why => ({ kind: 'warn', title: 'ℹ 同一個原因，不重複扣分', msg: `${why ? why + '\n' : ''}（這個原因剛才已經扣過分，同一個原因只扣一次。想補救的話，請回頭做還沒完成的步驟。）` });
    switch (a.kind) {
      case 'diag': out = a.out(); if (inSol) inc.done.add(a.id); break;
      case 'info': out = a.out(); a.onDo && a.onDo(); break;
      case 'verify':
        // onDone 可以回傳一則註解（例如驗證後才發現復發），會顯示在終端機與回饋面板
        if (needsMet && (!a.ready || a.ready())) { out = a.out(); inc.done.add(a.id); note = (a.onDone && a.onDone()) || null; }
        else { out = a.outBad(); st = 'notyet'; note = { kind: 'hint', msg: typeof a.hint === 'function' ? a.hint() : (a.hint || DEFAULT_HINT) }; }
        break;
      case 'act': {
        out = a.out();
        const e = needsMet ? null : (typeof a.early === 'function' ? a.early() : a.early) || GENERIC_EARLY;
        const blocked = a.blocked ? a.blocked() : null;   // 即使前置條件滿足，某些狀況下這個動作仍然不該做（例如復發後不能 RESUME）
        const eff = blocked || e;
        if (!(eff && eff.partial)) { a.onDo && a.onDo(); inc.done.add(a.id); }
        if (eff) {
          st = 'bad';
          // 扣分 key 帶原因代碼：同一個指令的「不同原因」（例如沒驗證／開機中／復發後 RESUME）各自計算
          const fresh = once(a.id + ':' + (eff.code || (blocked ? 'blocked' : 'early')), eff, eff.effect);
          note = fresh ? { kind: 'bad', title: '⚠ 指令已執行，但有後果', msg: `指令已經執行了，但：${eff.msg}${eff.partial ? ' 這一步還不算完成，確認好之後要再執行一次。' : ''}` } : REPEAT(eff.msg);
        }
        break;
      }
      case 'warn':   // 能做、但不必要：照樣執行，小扣分一次
        out = a.out(); a.onDo && a.onDo(); st = 'warn';
        note = once(a.id, a.penalty) ? { kind: 'warn', msg: `指令已經執行了。${a.penalty.msg}` } : REPEAT(a.penalty.msg);
        break;
      case 'bad':
        out = a.out(); st = 'bad';
        note = once(a.id, a.penalty, a.penalty.effect) ? { kind: 'bad', msg: a.penalty.msg } : REPEAT(a.penalty.msg);
        break;
      case 'alt':
        out = a.out(); a.onDo && a.onDo(); inc.altResolved = true; st = 'warn';
        note = once(a.id, a.penalty) ? { kind: 'warn', msg: a.penalty.msg } : REPEAT(a.penalty.msg);
        break;
    }
    // 做對一步（標準流程內、沒被扣分）：給一句理由，並告訴玩家下一步是哪一類動作
    if (!note && inSol && st === 'ok' && inc.done.has(a.id)) {
      const pg = progressOf(inc);
      note = { kind: 'good', title: `✓ 對！（標準流程 ${pg.done}/${pg.total}）`, msg: `為什麼對：${a.why || '這一步是標準流程的一部分。'}${a.look ? `\n看哪裡：${a.look}` : ''}\n${nextText(inc)}`, ref: a.ref, quiet: true };
    }
    inc.tried.add(a.id); inc.status[a.id] = st;
    pushTerm(a.cmd, out, note && !note.quiet ? note : null);
    if (note) S.feedback = { kind: note.kind, title: note.title || (note.kind === 'bad' ? '❌ 錯誤操作' : note.kind === 'warn' ? '⚠ 可以更好' : '💡 提示'), msg: note.msg, ref: note.ref, delta: { sla: S.sla - sla0, score: S.score - score0 } };
    // 結案條件：除了「純診斷」以外的標準步驟都完成就結案。純診斷沒做不會卡關，只在結案時列出漏掉哪些，並小扣分。
    // 節點已經驗證並 RESUME 之後，就不必再補 DRAIN（沒先 drain 的錯，在下一步的前置條件已經扣過分）。
    const waived = (d.waived ? d.waived(G, inc) : []).concat(inc.done.has('resume') ? ['drain'] : []);
    // 「純診斷」＝ kind 為 diag、而且不是任何標準步驟的前置條件（needs）。被 needs 擋住的診斷（例如 RMA 前的 Field Diagnostic）仍然必須補做。
    const gated = new Set(sol.flatMap(id => (inc.actions.find(x => x.id === id) || {}).needs || []));
    const pureDiag = id => (inc.actions.find(x => x.id === id) || {}).kind === 'diag' && !gated.has(id);
    const core = sol.filter(id => !pureDiag(id));
    if (S.incidents.includes(inc) && (inc.altResolved || core.every(id => inc.done.has(id) || waived.includes(id)))) {
      const ungated = sol.filter(id => pureDiag(id) && !inc.done.has(id));
      inc.missedDiag = ungated.map(id => inc.actions.find(x => x.id === id).cmd);
      // 小扣分（-30 分，不扣 SLA、不算「錯誤操作」次數）
      if (ungated.length && !inc.altResolved) { S.score -= 30; G.log(`扣 30 分：事件 #${inc.id} 沒有先蒐證就處理（${ungated.map(id => inc.actions.find(x => x.id === id).cmd).join('、')}）。真實值班時，事後別人無法回頭查根因。`, 'warn'); }
      resolveIncident(inc, inc.altResolved ? 'alt' : 'ok');
    }
    advanceHalves(actionHalves(a));
  }
  function resolveIncident(inc, how) {
    const d = DEFS[inc.type];
    S.incidents = S.incidents.filter(i => i !== inc);
    if (inc.node) {
      const nd = G.node(inc.node);
      if (nd && nd.fault === inc.id) { nd.fault = null; nd.faultKind = null; nd.blackhole = 0; if (nd.down && inc.type === 'SLURMD') { nd.down = false; nd.reason = ''; } }
      // 保險：這個事件設的 DRAIN，在結案時節點已經沒有故障、也不是 RMA → 解除，不留下孤兒 DRAIN
      if (nd && nd.drain && nd.drainBy === inc.id && !nd.fault && !nd.rma && !nd.rebootReq) { nd.drain = false; nd.reason = ''; nd.drainBy = null; G.log(`${nd.name}：事件結案，解除事件期間設的 DRAIN`); }
    }
    d.onResolve && d.onResolve(G, inc);
    if (selected === inc) selected = S.incidents[0] || null;
    if (how === 'auto') { G.log(`事件 #${inc.id} 隨 job 結束而消失（未計分）`); return; }
    const el = S.tick - inc.at;
    const speed = Math.max(0.5, 1.5 - 0.05 * el);
    let bonus = Math.round((150 + 60 * S.level) * speed * (how === 'alt' ? 0.3 : 1));
    S.score += bonus; S.resolved++;
    const sol = solSteps(inc);
    const traps = inc.actions.filter(a => a.kind === 'bad' && a.penalty && a.penalty.msg).map(a => ({ cmd: a.cmd, why: a.penalty.msg }));
    const missed = inc.missedDiag && inc.missedDiag.length ? `\n\n⚠ 你漏掉的診斷步驟：${inc.missedDiag.join('、')}。節點修好了所以照樣結案，但先蒐證才能確認根因、留下紀錄。` : '';
    S.feedback = { kind: 'good', title: `✅ 已解決：${inc.title}`, msg: (typeof d.explain === 'function' ? d.explain(inc) : d.explain) + missed, sol, traps, delta: { score: bonus }, how };
    G.log(`✅ 事件 #${inc.id} 解決（+${bonus} 分，用時 ${el * TICK_MIN} 分鐘）`, 'good');
  }

  // ---------- 終端機 ----------
  function pushTerm(cmd, out, note) {
    S.term.push({ cmd, out, note, t: S.tick });
    if (S.term.length > 30) S.term.shift();
  }

  // ---------- 畫面 ----------
  function render() {
    if (!S) return;
    const t = G.date(S.tick);
    $('#clock').textContent = `${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}`;
    const m = S.tick * TICK_MIN; $('#elapsed').textContent = `經過 ${Math.floor(m / 60)}h${p2(m % 60)}m${S.half ? ' +2.5 分' : ''}`;
    $('#level').textContent = S.level;
    $('#score').textContent = S.score;
    const slaEl = $('#sla'); slaEl.textContent = S.sla.toFixed(2) + '%'; slaEl.className = S.sla < 93 ? 'bad' : S.sla < 97 ? 'warn' : 'good';
    const best = loadBest(); $('#best').textContent = best ? best.score : '—';
    $('#spares').textContent = `GPU ×${S.spares.gpu}　NVMe ×${S.spares.disk}`;
    // 節點
    $('#nodes').innerHTML = S.nodes.map(n => {
      const st = G.slurmState(n); const j = n.jobId && S.jobs.running.find(x => x.id === n.jobId);
      const util = j ? (j.hung ? 0 : 88 + (j.id * 7 + S.tick * 3 + parseInt(n.name.slice(3))) % 12) : 0;
      const flag = n.fault ? (n.faultKind === 'ib' ? '🔌' : n.faultKind === 'slurmd' ? '💀' : '⚠') : n.rma ? '📦' : n.rebootReq ? '🔄' : '';
      return `<div class="node st-${st.toLowerCase()}${n.fault ? ' fault' : ''}" data-node="${n.name}" title="${esc(n.reason || '')}"><div class="nn">${n.name} <span class="flag">${flag}</span></div><div class="ns">${st}${j ? ' · ' + j.id : ''}</div><div class="bar"><i style="width:${util}%"></i></div><div class="nu">GPU ${util}%</div></div>`;
    }).join('');
    // Slurm
    const run = S.jobs.running, pend = S.jobs.pending;
    const gpusBusy = run.reduce((a, j) => a + j.n * 8, 0);
    $('#slurm').innerHTML = `<div class="kv"><b>${run.length}</b> running · <b>${pend.length}</b> pending · GPU 使用 <b>${gpusBusy}</b>/96 · 完成 ${S.jobs.done} · 失敗 ${S.jobs.failed}</div>` +
      `<table class="jobs"><tr><th>JOBID</th><th>USER</th><th>NAME</th><th>ST</th><th>NODES</th></tr>` +
      run.slice(0, 6).map(j => `<tr class="${j.hung ? 'hung' : ''}"><td>${j.id}</td><td>${j.user}</td><td>${j.name}</td><td>R</td><td>${G.nodelist(j.nodes)}</td></tr>`).join('') +
      pend.slice(0, 3).map(j => `<tr class="pd"><td>${j.id}</td><td>${j.user}</td><td>${j.name}</td><td>PD</td><td>(${j.n} nodes)</td></tr>`).join('') + `</table>`;
    // 電力
    const draw = G.totalDraw(), pct = Math.min(100, draw / S.power.cap * 100);
    $('#power').innerHTML = gauge(`${draw.toFixed(1)} / ${S.power.cap} kW`, pct, draw > S.power.cap ? 'bad' : pct > 85 ? 'warn' : 'good') + `<div class="kv">GPU power limit：<b>${S.power.pl} W</b>${S.power.capUntil ? ` · UPS 維護剩 ${(S.power.capUntil - S.tick) * TICK_MIN} 分` : ''}</div>`;
    // 冷卻
    const c = S.cool, tp = Math.min(100, (c.supply - 25) / (THERMAL_MAX - 25) * 100);
    $('#cooling').innerHTML = gauge(`供水 ${c.supply.toFixed(1)}°C（上限 ${THERMAL_MAX}°C）`, tp, c.supply >= 40 ? 'bad' : c.supply >= 36 ? 'warn' : 'good') +
      `<div class="kv">回水 ${(c.supply + draw / 12).toFixed(1)}°C · 流量 <b class="${c.flow < 80 ? 'bad' : ''}">${c.flow} LPM</b> · ΔP ${c.dp.toFixed(1)} bar · Pump ${c.pumpFail ? '<b class="bad">2 故障</b>' : 'OK'}</div>`;
    // Ceph / 網路
    const ch = S.ceph.err ? 'HEALTH_ERR' : S.ceph.down ? 'HEALTH_WARN' : 'HEALTH_OK';
    const ibBad = S.nodes.filter(n => n.faultKind === 'ib').map(n => n.name);
    $('#storage').innerHTML = `<div class="kv">Ceph <b class="${ch === 'HEALTH_OK' ? 'good' : ch === 'HEALTH_WARN' ? 'warn' : 'bad'}">${ch}</b> · OSD ${S.ceph.total - S.ceph.down}/${S.ceph.total} up</div><div class="kv">InfiniBand NDR 400G：<b class="${ibBad.length ? 'warn' : 'good'}">${ibBad.length ? ibBad.join(',') + ' 抖動' : '全部 Active'}</b></div><div class="kv">失效節點 ${unavailableNodes()}/${FAIL_NODES_MAX}（達上限即 Game Over）</div>`;
    // 事件（整塊重繪會讓鍵盤焦點掉到 body，先記下焦點在哪顆按鈕，重繪後還原）
    const ae = document.activeElement, focusSel = ae && ae.matches && ae.matches('.incident[data-inc], .action[data-id]') ? (ae.classList.contains('incident') ? `.incident[data-inc="${ae.dataset.inc}"]` : `.action[data-id="${ae.dataset.id}"]`) : null;
    $('#incidents').innerHTML = S.incidents.length ? S.incidents.slice().sort((x, y) => prioOf(x) - prioOf(y) || x.id - y.id).map(i => `<button class="incident sev-${i.sev}${i === selected ? ' sel' : ''}" data-inc="${i.id}" data-type="${i.type}"><span class="iid">#${i.id}</span> ${esc(i.title)}<small>${(S.tick - i.at) * TICK_MIN} 分鐘前 · <b class="prog">標準流程 ${progressOf(i).done}/${progressOf(i).total}</b> · 每 5 分鐘 SLA -${(i.impact * (1 + 0.1 * (S.level - 1))).toFixed(2)}%${i.type === 'CDU' && G.coolEta() !== null ? ` · <b class="bad">🔥 最優先：預估 ${G.coolEta() * TICK_MIN} 分鐘後熱關機</b>` : ''}</small></button>`).join('') : '<div class="calm">目前沒有事件。☕ 等待時間推進，或趁機喝口咖啡。</div>';
    // 動作
    if (selected && S.incidents.includes(selected)) {
      const pg = progressOf(selected);
      $('#act-title').textContent = `#${selected.id} 🛠 一次執行一個指令（按下去就立刻執行）· 進度 ${pg.done}/${pg.total}`;
      const LABEL = { done: '✓ 已完成', bad: '✗ 已執行但被扣分', warn: '⚠ 已執行，可以更好', notyet: '… 尚未生效', tried: '已看過' };
      $('#actions').innerHTML = selected.actions.map(a => {
        const s0 = selected.status[a.id];
        const st = s0 === 'bad' ? 'bad' : s0 === 'warn' ? 'warn' : s0 === 'notyet' ? 'notyet' : selected.done.has(a.id) ? 'done' : selected.tried.has(a.id) ? 'tried' : '';
        return `<div class="arow"><button class="action ${st}" data-id="${a.id}"${st ? ` title="${LABEL[st]}"` : ''}><span class="ac"><code>${esc(a.cmd)}</code>${a.desc ? `<span class="desc">${esc(a.desc)}</span>` : ''}</span><small>約 ${actionHalves(a) * TICK_MIN / 2} 分鐘${st ? ` · ${LABEL[st]}` : ''}</small></button>${a.ref ? refBtn(a.ref) : ''}</div>`;
      }).join('');
    } else { $('#act-title').textContent = '可執行的指令'; $('#actions').innerHTML = '<div class="calm">選一個事件來處理。</div>'; }
    if (focusSel && document.activeElement !== document.querySelector(focusSel)) { const el = document.querySelector(focusSel); if (el) el.focus(); }
    // 終端機
    $('#terminal').innerHTML = S.term.map(e => `<div class="tl"><span class="prompt">[root@mgmt01 ~]#</span> <span class="cmd">${esc(e.cmd)}</span>\n${e.out ? esc(e.out) : '<span class="muted">(無輸出，指令成功)</span>'}${e.note ? `\n<span class="note ${e.note.kind}">» ${esc(e.note.msg)}</span>` : ''}</div>`).join('');
    const term = $('#terminal'); term.scrollTop = term.scrollHeight;
    // 回饋
    const f = S.feedback, fb = $('#feedback');
    if (f) {
      fb.className = 'panel fb-' + f.kind; fb.hidden = false;
      const dl = f.delta ? [f.delta.score ? `分數 ${f.delta.score > 0 ? '+' : ''}${f.delta.score}` : '', f.delta.sla ? `SLA ${f.delta.sla.toFixed(2)}%` : ''].filter(Boolean).join(' · ') : '';
      fb.innerHTML = `<h3>${esc(f.title)}</h3>${dl ? `<div class="delta">${dl}</div>` : ''}<p>${esc(f.msg)}</p>${f.ref ? `<p>${refLink(f.ref)}</p>` : ''}${f.sol ? `<details open><summary>標準處理流程（每一步為什麼要做）</summary>${stepsHtml(f.sol)}</details>` : ''}${f.traps && f.traps.length ? `<details><summary>這題的陷阱指令（為什麼不能做）</summary>${stepsHtml(f.traps, 'ul')}</details>` : ''}`;
    } else fb.hidden = true;
    // 日誌
    $('#log').innerHTML = S.log.slice(0, 14).map(l => { const d = G.date(l.t); return `<li class="${l.cls}"><span>${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}</span> ${esc(l.msg)}</li>`; }).join('');
    // Game over
    if (S.over) {
      $('#gameover').hidden = false;
      $('#go-reason').textContent = S.reason;
      $('#go-stats').innerHTML = `撐了 <b>${Math.floor(S.tick * TICK_MIN / 60)} 小時 ${S.tick * TICK_MIN % 60} 分</b>（Lv.${S.level}）· 解決事件 <b>${S.resolved}</b> 起 · 錯誤操作 ${S.penalties} 次<br>${S.shiftDone ? '🌅 已完成夜班交接 · ' : ''}最終分數 <b id="go-score">${S.score}</b>${S.newBest ? ' <span class="newbest">🏆 新紀錄！</span>' : ''}`;
      $('#go-sol').innerHTML = S.overSol && S.overSol.length ? '<h3>還沒解決的事件，標準流程是：</h3>' + S.overSol.map(o => `<details open><summary>${esc(o.title)}</summary>${stepsHtml(o.steps)}</details>`).join('') : '';
      const b = loadBest(); $('#go-best').textContent = b ? `最高分：${b.score}（撐了 ${Math.floor(b.ticks * TICK_MIN / 60)}h${p2(b.ticks * TICK_MIN % 60)}m、解決 ${b.resolved} 起）` : '';
    } else $('#gameover').hidden = true;
  }
  // ---------- 指令說明（modal） ----------
  const CATS = ['蒐證', '止血', '修復', '驗證', '放行', '陷阱／替代'];
  const TYPE_NAME = { XID79: 'Xid 79（GPU 掉卡）', XID94: 'Xid 94（contained ECC）', XID95: 'Xid 95（uncontained ECC）', SLURMD: '節點 Not responding', CDU: 'CDU 冷卻故障', CEPH_DAEMON: 'Ceph OSD down（daemon）', CEPH_DISK: 'Ceph OSD down（壞碟）', HUNG: 'Job 卡死', IB: 'IB 鏈路抖動', POWER: '電力超限' };
  const refBtn = id => `<button class="refbtn" data-ref="${esc(id)}" title="這個指令的說明" aria-label="這個指令的說明">ℹ</button>`;
  const refLink = id => ` <button class="reflink" data-ref="${esc(id)}">📖 指令說明</button>`;
  const usedIn = id => Object.keys(GUIDE.ref || {}).filter(t => Object.values(GUIDE.ref[t]).includes(id)).map(t => TYPE_NAME[t] || t);
  function buildRef() {
    const dd = (t, s) => `<dt>${t}</dt><dd>${s}</dd>`;
    $('#ref-list').innerHTML = CATS.map(cat => {
      const items = CMDS.filter(c => c.cat === cat); if (!items.length) return '';
      return `<section class="refcat" data-cat="${esc(cat)}"><h3>${esc(cat)}</h3>` + items.map(c => {
        const used = usedIn(c.id);
        const q = [c.cmd, c.what, c.when, c.look, c.risk, c.cat, used.join(' ')].join(' ').toLowerCase();
        return `<details class="refitem" id="ref-${esc(c.id)}" data-q="${esc(q)}"><summary><code>${esc(c.cmd)}</code></summary><dl>${dd('它在做什麼', esc(c.what))}${dd('什麼時候用', esc(c.when) + (used.length ? `<br><span class="muted">會用到的題目：${esc(used.join('、'))}</span>` : ''))}${dd('輸出要看哪裡', esc(c.look))}${dd('常見誤用或風險', esc(c.risk))}</dl></details>`;
      }).join('') + '</section>';
    }).join('') + '<p class="muted refnone" hidden>找不到符合的指令。</p>';
  }
  function filterRef() {
    const q = $('#ref-search').value.trim().toLowerCase(); let n = 0;
    document.querySelectorAll('#ref-list .refitem').forEach(el => { const hit = !q || el.dataset.q.includes(q); el.hidden = !hit; if (hit) n++; el.open = !!q && hit; });
    document.querySelectorAll('#ref-list .refcat').forEach(s => { s.hidden = !s.querySelector('.refitem:not([hidden])'); });
    document.querySelector('#ref-list .refnone').hidden = n > 0;
  }
  function openRef(id) {
    $('#ref-overlay').hidden = false; $('#ref-search').value = ''; filterRef();
    document.querySelectorAll('#ref-list .refitem').forEach(el => { el.open = false; el.classList.remove('hl'); });
    const el = id && document.getElementById('ref-' + id);
    if (el) { el.open = true; el.classList.add('hl'); el.scrollIntoView({ block: 'center' }); }
    else $('#ref-search').focus();
  }
  function closeRef() { $('#ref-overlay').hidden = true; }
  function stepsHtml(steps, tag) { tag = tag || 'ol'; return `<${tag} class="steps">${steps.map(s => `<li><code>${esc(s.cmd)}</code>${s.why ? `<span class="why">${esc(s.why)}</span>` : ''}${s.look ? `<span class="look">看哪裡：${esc(s.look)}</span>` : ''}${s.ref ? refLink(s.ref) : ''}</li>`).join('')}</${tag}>`; }
  function gauge(label, pct, cls) { return `<div class="gauge ${cls}"><i style="width:${pct.toFixed(1)}%"></i><span>${esc(label)}</span></div>`; }

  // ---------- 事件繫結 ----------
  function start() {
    if (params.get('seed')) rand = mulberry32(Number(params.get('seed')));
    newState(); S.tutorial = !!$('#opt-tutorial').checked; $('#start-overlay').hidden = true; $('#gameover').hidden = true; render();
  }
  document.addEventListener('click', e => {
    if (e.target.id === 'ref-overlay') return closeRef();
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'btn-ref') return openRef();
    if (b.id === 'btn-ref-close') return closeRef();
    if (b.dataset.ref) return openRef(b.dataset.ref);
    if (b.id === 'btn-start' || b.id === 'btn-restart') return start();
    if (!S || S.over) return;
    if (b.id === 'btn-wait') return advance(1);
    if (b.id === 'btn-wait6') return advance(6);
    if (b.id === 'btn-hint') { if (selected && S.incidents.includes(selected)) showHint(selected); return; }
    if (b.classList.contains('incident')) { selected = S.incidents.find(i => i.id === Number(b.dataset.inc)); return render(); }
    if (b.classList.contains('action') && selected) { const a = selected.actions.find(x => x.id === b.dataset.id); if (a) runAction(selected, a); }
  });
  document.addEventListener('keydown', e => { if (e.key === ' ' && S && !S.over && $('#start-overlay').hidden && e.target === document.body) { e.preventDefault(); advance(1); } });
  buildRef(); document.addEventListener('input', e => { if (e.target && e.target.id === 'ref-search') filterRef(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#ref-overlay').hidden) closeRef(); });
  const b0 = loadBest(); if (b0) $('#start-best').textContent = `目前最高分：${b0.score}`;
  // 新手模式：第一次玩（沒有最高分紀錄）預設勾選；?tutorial=1 強制開啟；帶 ?seed 的測試網址預設不勾
  $('#opt-tutorial').checked = params.get('tutorial') === '1' || (!b0 && !params.has('seed'));

  // ---------- 測試／除錯掛勾（不影響正常遊玩） ----------
  window.HPC = {
    G, get state() { return S; },
    spawn(type, node, flags) { const i = spawn(type, node, flags); render(); return i && i.id; },
    setAutoSpawn(v) { autoSpawn = !!v; },
    select(id) { selected = S.incidents.find(i => i.id === id) || selected; render(); },
    solution(id) { const i = S.incidents.find(x => x.id === id); return i ? solOf(i).slice() : null; },
  };
})();
