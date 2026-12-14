#!/usr/bin/env python3
"""HPC 值班模擬器 端對端測試（Playwright, headless Chromium）
用法：python3 tests/e2e.py http://localhost:8811/ [http://localhost:8812/hpc-oncall-sim/ ...]
截圖輸出到環境變數 SHOT_DIR（預設 /tmp）。"""
import os, sys
from playwright.sync_api import sync_playwright

SHOT_DIR = os.environ.get('SHOT_DIR', '/tmp')
results = []
def check(name, cond, info=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{info}]' if info != '' else ''))

ALL_TYPES = ['XID79', 'XID94', 'XID95', 'SLURMD', 'CDU', 'CEPH_DAEMON', 'CEPH_DISK', 'HUNG', 'IB', 'POWER']
st = lambda page, expr: page.evaluate(f'() => HPC.state.{expr}')

def fresh(page, base, seed):
    page.goto(f'{base}?seed={seed}'); page.wait_for_load_state('networkidle')
    page.click('#btn-start'); page.evaluate('HPC.setAutoSpawn(false)')

def run_solution(page, inc_id):
    # 照標準流程點；驗證類指令（等 job 跑完／重開機／backfill）還沒生效時，就再點一次（每點一次過 5 分鐘）。
    # 標準流程可能中途改變（例如 XID79 復發後改走 RMA），所以每做完一步就重新讀取還沒完成的步驟。
    page.click(f'.incident[data-inc="{inc_id}"]')
    is_open = f'(() => {{ const i = HPC.state.incidents.find(x => x.id == {inc_id}); return !!i && !HPC.state.over }})()'
    remaining = f'(() => {{ const i = HPC.state.incidents.find(x => x.id == {inc_id}); return i ? HPC.solution({inc_id}).filter(a => !i.done.has(a)) : [] }})()'
    guard = 0
    while page.evaluate(is_open) and guard < 60:
        guard += 1
        todo = page.evaluate(remaining)
        if not todo: break
        aid = todo[0]
        for _ in range(120):
            if not page.evaluate(f'(() => {{ const i = HPC.state.incidents.find(x => x.id == {inc_id}); return !!i && !i.done.has("{aid}") && !HPC.state.over }})()'): break
            page.click(f'#actions .action[data-id="{aid}"]')
            if page.evaluate(remaining)[:1] != [aid]: break  # 流程改變了，重新讀取

def act(page, aid):
    page.click(f'#actions .action[data-id="{aid}"]')
def inc_of(page, inc_id, expr):
    return page.evaluate(f'(() => {{ const i = HPC.state.incidents.find(x => x.id == {inc_id}); return i ? ({expr}) : null }})()')
def node_of(page, name, expr):
    return page.evaluate(f'(() => {{ const n = HPC.state.nodes.find(x => x.name == "{name}"); return {expr} }})()')

def open_incident_ids(page):
    return page.evaluate('HPC.state.incidents.map(i => i.id)')

def run(base, tag):
    print(f'\n===== {base} =====')
    with sync_playwright() as p:
        br = p.chromium.launch()
        page = br.new_context(viewport={'width': 1440, 'height': 1000}).new_page()
        errors, bad = [], []
        page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('response', lambda r: bad.append(f'{r.status} {r.url}') if r.status >= 400 else None)

        # 1. 載入
        page.goto(base + '?seed=7'); page.wait_for_load_state('networkidle')
        check('載入無 console 錯誤', not errors, '; '.join(errors)[:300])
        check('靜態資源無 4xx/5xx', not bad, '; '.join(bad)[:300])
        check('開始畫面顯示', page.is_visible('#start-overlay') and '今晚你值班' in page.inner_text('#start-overlay'))

        # 2. 開始遊戲
        page.click('#btn-start'); page.evaluate('HPC.setAutoSpawn(false)')
        check('開始後遮罩消失', not page.is_visible('#start-overlay'))
        check('儀表板 12 個節點', page.locator('#nodes .node').count() == 12)
        check('有 running job', st(page, 'jobs.running.length') > 0, st(page, 'jobs.running.length'))
        check('SLA 100%', page.inner_text('#sla') == '100.00%')

        # 3. 正確解決一個事件
        inc = page.evaluate("HPC.spawn('SLURMD')")
        node = page.evaluate(f'HPC.state.incidents.find(i=>i.id=={inc}).node')
        check('事件卡出現', page.locator(f'.incident[data-inc="{inc}"]').count() == 1)
        check('節點顯示 DOWN', 'DOWN' in page.inner_text(f'.node[data-node="{node}"]'))
        score0 = int(page.inner_text('#score'))
        run_solution(page, inc)
        check('事件已清除', page.locator(f'.incident[data-inc="{inc}"]').count() == 0)
        check('解決數 = 1', st(page, 'resolved') == 1)
        check('分數上升', int(page.inner_text('#score')) > score0, f"{score0} -> {page.inner_text('#score')}")
        fb = page.inner_text('#feedback')
        check('顯示繁中解說', '已解決' in fb and 'slurmd' in fb, fb[:80])
        check('終端機顯示指令輸出', 'systemctl status slurmd' in page.inner_text('#terminal') and 'oom-kill' in page.inner_text('#terminal'))
        check('節點恢復可排程', 'DOWN' not in page.inner_text(f'.node[data-node="{node}"]'))
        check('無錯誤操作', st(page, 'penalties') == 0)

        # 4. 錯誤操作（purge 健康的 OSD）
        inc = page.evaluate("HPC.spawn('CEPH_DAEMON')")
        page.click(f'.incident[data-inc="{inc}"]')
        page.click('#actions .action[data-id="detail"]'); page.click('#actions .action[data-id="smart"]')
        check('smartctl 輸出 PASSED', 'PASSED' in page.inner_text('#terminal'))
        sla0, score0 = st(page, 'sla'), st(page, 'score')
        page.click('#actions .action[data-id="purge"]')
        check('錯誤操作 → SLA 大幅下降', sla0 - st(page, 'sla') >= 4, f"{sla0:.2f} -> {st(page, 'sla'):.2f}")
        check('錯誤操作 → 分數扣除', st(page, 'score') < score0, f"{score0} -> {st(page, 'score')}")
        check('錯誤操作計數 = 1', st(page, 'penalties') == 1)
        check('顯示錯誤說明', '錯誤操作' in page.inner_text('#feedback') and '健康' in page.inner_text('#feedback'))
        check('Ceph 升級為 HEALTH_ERR', 'HEALTH_ERR' in page.inner_text('#storage'))
        page.screenshot(path=f'{SHOT_DIR}/{tag}_wrong_choice.png', full_page=True)
        check('事件仍未解決', page.locator(f'.incident[data-inc="{inc}"]').count() == 1)
        page.click('#actions .action[data-id="restart"]'); page.click('#actions .action[data-id="verify"]')
        check('補救後事件解決', page.locator(f'.incident[data-inc="{inc}"]').count() == 0 and 'HEALTH_OK' in page.inner_text('#storage'))
        # 順序錯誤：XID79 沒 drain 就 power cycle
        inc = page.evaluate("HPC.spawn('XID79', undefined, {recur: false})")
        page.click(f'.incident[data-inc="{inc}"]'); page.click('#actions .action[data-id="dmesg"]')
        p0 = st(page, 'penalties'); page.click('#actions .action[data-id="cycle"]')
        check('沒 drain 就重開 → 懲罰', st(page, 'penalties') == p0 + 1 and 'drain' in page.inner_text('#feedback'))
        check('被扣分的指令也真的執行了（終端機成功＝狀態成功）', inc_of(page, inc, 'i.done.has("cycle")') and '指令已經執行了' in page.inner_text('#feedback'))
        check('被扣分的指令按鈕為紅色「已執行但被扣分」', page.locator('#actions .action[data-id="cycle"].bad').count() == 1 and '被扣分' in page.inner_text('#actions .action[data-id="cycle"]'))
        run_solution(page, inc)
        check('XID79 之後仍可正確解決', page.locator(f'.incident[data-inc="{inc}"]').count() == 0)

        # 5. 所有事件類型都能用標準流程解決（新的一局）
        fresh(page, base, 11)
        for t in ALL_TYPES:
            for _ in range(10):
                inc = page.evaluate(f"HPC.spawn('{t}')")
                if inc: break
                page.click('#btn-wait')
            if not inc:
                check(f'{t} 可生成', False); continue
            run_solution(page, inc)
            gone = inc not in open_incident_ids(page)
            check(f'{t} 標準流程可解決', gone and '已解決' in page.inner_text('#feedback'))
            if t == 'XID95':
                page.screenshot(path=f'{SHOT_DIR}/{tag}_resolved_xid95.png', full_page=True)
        check('10 類事件零錯誤操作', st(page, 'penalties') == 0, st(page, 'penalties'))
        check('沒有因測試而 Game Over', not st(page, 'over'))

        # 5b. 審題修正（2026-12-08）：止血動作一律生效、同因只扣一次、事件優先度與各題流程
        fresh(page, base, 5)
        # P0-1/P0-2：dmesg 之前就 drain → 立刻生效、不扣分（recur: false 固定不復發）
        inc = page.evaluate("HPC.spawn('XID79', 'gpu06', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        act(page, 'drain')
        check('XID79 在 dmesg 之前就 drain：節點真的 DRAIN、零扣分', node_of(page, 'gpu06', 'n.drain') and st(page, 'penalties') == 0 and 'DRAIN' in page.inner_text('.node[data-node="gpu06"]'))
        for a in ['dmesg', 'cycle']: act(page, a)
        check('power cycle 指令結束時節點還在 REBOOT（開機約 10 分鐘）', 'REBOOT' in page.inner_text('.node[data-node="gpu06"]'))
        act(page, 'verify')
        check('開機中 nvidia-smi 為虛線（尚未生效）、提示請按「等待」、不扣分', page.locator('#actions .action[data-id="verify"].notyet').count() == 1 and '等待' in page.inner_text('#feedback') and st(page, 'penalties') == 0)
        page.click('#btn-wait'); act(page, 'verify')
        check('power cycle 後 nvidia-smi 驗證通過、不扣分', inc_of(page, inc, 'i.done.has("verify")') and st(page, 'penalties') == 0)
        act(page, 'resume')
        check('先 drain 之後照標準流程：事件解決、零扣分', page.locator(f'.incident[data-inc="{inc}"]').count() == 0 and st(page, 'penalties') == 0, st(page, 'penalties'))
        fresh(page, base, 5)
        # 開機中 RESUME：開機完成後未驗證的節點要維持 DRAIN（不變黑洞）
        inc = page.evaluate("HPC.spawn('XID79', 'gpu10', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['drain', 'cycle', 'resume']: act(page, a)
        for _ in range(3): page.click('#btn-wait')
        check('開機中／驗證前 RESUME：節點仍是 DRAIN、沒有黑洞', node_of(page, 'gpu10', 'n.drain') and node_of(page, 'gpu10', '(n.blackhole || 0)') == 0 and 'DRAIN' in page.inner_text('.node[data-node="gpu10"]'))
        check('RESUME 回饋說明 DRAIN 被清掉、會變成黑洞', 'DRAIN 被清掉' in page.inner_text('#feedback') and '黑洞' in page.inner_text('#feedback'))
        run_solution(page, inc)
        # 半 tick 時鐘：不顯示像秒數的 :30
        inc = page.evaluate("HPC.spawn('XID79', 'gpu10', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        if not st(page, 'half'): act(page, 'dmesg')  # 診斷指令 2.5 分鐘 → 停在半 tick
        check('時鐘不顯示 :30（不會被看成秒）', page.inner_text('#clock').count(':') == 1 and (not st(page, 'half') or page.inner_text('#elapsed').endswith('+2.5 分')), page.inner_text('#clock') + ' / ' + page.inner_text('#elapsed'))
        run_solution(page, inc)
        # XID79 復發 → RMA
        inc = page.evaluate("HPC.spawn('XID79', 'gpu11', {recur: true})"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['drain', 'dmesg', 'cycle']: act(page, a)
        page.click('#btn-wait'); act(page, 'verify')
        check('XID79 復發：驗證後回饋面板直接警告「復發」、終端機出現新的 Xid 79', '復發' in page.inner_text('#feedback') and page.inner_text('#terminal').count(': 79,') >= 2)
        act(page, 'dmesg')
        check('XID79 復發：再 dmesg 看得到開機後的新 Xid 79', ': 79,' in page.evaluate('HPC.state.term[HPC.state.term.length - 1].out'))
        check('XID79 復發：驗證通過後記錄復發，事件仍開著、節點維持 DRAIN', inc_of(page, inc, 'i.flags.recurred') and inc in open_incident_ids(page) and node_of(page, 'gpu11', 'n.drain') and '復發' in page.inner_text('#log'))
        p0 = st(page, 'penalties'); act(page, 'resume')
        check('XID79 復發後 RESUME：扣分、事件不結案、節點維持 DRAIN', st(page, 'penalties') == p0 + 1 and inc in open_incident_ids(page) and node_of(page, 'gpu11', 'n.drain'))
        check('XID79 復發後 RESUME：回饋說明原因是復發', '復發' in page.inner_text('#feedback'))
        act(page, 'rma')
        check('XID79 復發後開 RMA：事件結案', inc not in open_incident_ids(page) and '已解決' in page.inner_text('#feedback'))
        inc = page.evaluate("HPC.spawn('XID79', 'gpu12', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        sp0 = st(page, 'spares.gpu'); act(page, 'rma')
        check('XID79 沒復發就開 RMA：扣分、不用掉備品', st(page, 'penalties') == p0 + 2 and st(page, 'spares.gpu') == sp0)
        run_solution(page, inc)
        # P0-3：連鎖扣分與重複點擊
        inc = page.evaluate("HPC.spawn('XID79', 'gpu07', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        pb = st(page, 'penalties')
        act(page, 'cycle'); p1 = st(page, 'penalties') - pb; act(page, 'drain'); act(page, 'dmesg'); act(page, 'verify'); act(page, 'verify'); act(page, 'resume')
        check('一個錯誤（沒 drain 就重開）只扣一次，不連鎖；之後補做的步驟都算數、事件結案', p1 == 1 and st(page, 'penalties') - pb == 1 and inc not in open_incident_ids(page), st(page, 'penalties') - pb)
        act_n = lambda aid, n: [act(page, aid) for _ in range(n)]
        inc = page.evaluate("HPC.spawn('XID79', 'gpu08', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        p0 = st(page, 'penalties'); s0 = st(page, 'sla'); act_n('reset', 3); act_n('slurmd', 2)
        check('XID79 的 nvidia-smi -r／restart slurmd 是參考指令：重複點也不扣分', st(page, 'penalties') == p0, st(page, 'penalties') - p0)
        act(page, 'drain'); p1 = st(page, 'penalties'); act_n('resume', 3)
        check('重複點同一個會扣分的指令（沒驗證就 RESUME）只扣一次', st(page, 'penalties') == p1 + 1 and 'bad' in page.get_attribute('#actions .action[data-id="resume"]', 'class'), st(page, 'penalties') - p1)
        run_solution(page, inc)
        # 5d. 第三輪審題（2026-12-14）
        # P1-1：漏掉純診斷（dmesg）也能結案，結案時列出漏掉的步驟
        fresh(page, base, 5)
        inc = page.evaluate("HPC.spawn('XID79', 'gpu03', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['drain', 'cycle']: act(page, a)
        page.click('#btn-wait'); act(page, 'verify'); act(page, 'resume')
        check('P1-1 XID79 沒做 dmesg：節點修好就結案、列出漏掉的診斷、不算錯誤操作', inc not in open_incident_ids(page) and '漏掉的診斷步驟' in page.inner_text('#feedback') and st(page, 'penalties') == 0)
        # P1-2：沒先 drain → 驗證 → RESUME 後結案，節點不會留在 DRAIN
        inc = page.evaluate("HPC.spawn('XID79', 'gpu04', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        act(page, 'cycle'); page.click('#btn-wait'); act(page, 'verify'); act(page, 'resume')
        for _ in range(6): page.click('#btn-wait')
        check('P1-2 事件結案後節點不會留在 DRAIN（沒有孤兒節點）', inc not in open_incident_ids(page) and not node_of(page, 'gpu04', 'n.drain') and 'DRAIN' not in page.inner_text('.node[data-node="gpu04"]'))
        # P1-4：進度、做對的回饋、提示按鈕、結案展開標準流程、要等待時明寫
        fresh(page, base, 5)
        inc = page.evaluate("HPC.spawn('XID79', 'gpu05', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        check('P1-4 事件卡與指令區顯示進度 0/5', '標準流程 0/5' in page.inner_text(f'.incident[data-inc="{inc}"]') and '進度 0/5' in page.inner_text('#act-title'))
        check('P1-4 指令按鈕附白話說明', all(len(t.split('\n')) >= 2 for t in page.locator('#actions .action').all_inner_texts()))
        act(page, 'dmesg')
        check('P1-4 正解步驟後回饋面板立刻有理由與下一步類別、進度變 1/5', '✓ 對' in page.inner_text('#feedback') and '下一步：止血' in page.inner_text('#feedback') and '標準流程 1/5' in page.inner_text(f'.incident[data-inc="{inc}"]'))
        s0 = st(page, 'score'); page.click('#btn-hint')
        check('P1-4 💡 提示按鈕：顯示下一步類別與理由、扣 20 分', '提示' in page.inner_text('#feedback') and 'DRAIN' in page.inner_text('#feedback') and st(page, 'score') == s0 - 20, st(page, 'score') - s0)
        run_solution(page, inc)
        check('P1-4 結案時標準流程預設展開、每步附理由', page.locator('#feedback details[open] ol.steps li').count() == 5 and page.locator('#feedback ol.steps .why').count() == 5)
        fresh(page, base, 11)
        for _ in range(14): page.click('#btn-wait')
        inc = page.evaluate("HPC.spawn('XID94', 'gpu05')"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['dmesg', 'remap', 'reboot']: act(page, a)
        check('P1-4 XID94 reboot ASAP 後明寫「請按「等待」」', '請按「等待」' in page.inner_text('#feedback'))
        # P1-4：新手模式第一關固定 XID79、指令不打亂
        page.goto(f'{base}?tutorial=1'); page.wait_for_load_state('networkidle')
        check('新手模式：?tutorial=1 時開始畫面已勾選', page.is_checked('#opt-tutorial'))
        page.click('#btn-start')
        for _ in range(3): page.click('#btn-wait')
        order = page.evaluate('HPC.state.incidents.length ? HPC.state.incidents[0].actions.map(a => a.id) : []')
        check('新手模式：第一個事件是 XID79、指令照定義順序', page.evaluate('HPC.state.incidents.length && HPC.state.incidents[0].type') == 'XID79' and order == ['dmesg', 'jprev', 'sel', 'aer', 'drain', 'cycle', 'verify', 'resume', 'rma', 'reset', 'slurmd'], order)
        # 5e. 第五輪：答對給完整理由、遊戲內指令說明
        fresh(page, base, 5)
        inc = page.evaluate("HPC.spawn('XID79', 'gpu05', {recur: false})"); page.click(f'.incident[data-inc="{inc}"]')
        act(page, 'dmesg')
        fbt = page.inner_text('#feedback')
        check('R5 答對回饋：為什麼對（和事件的關聯）、看哪裡（關鍵字）、下一步類別', '為什麼對：' in fbt and 'Xid 79' in fbt and '看哪裡：' in fbt and 'fallen off the bus' in fbt and '下一步：止血' in fbt)
        check('R5 每個按鈕旁都有 ℹ 指令說明連結', page.locator('#actions .arow').count() == page.locator('#actions .action').count() == page.locator('#actions .refbtn').count() and page.locator('#actions .refbtn').count() > 5)
        page.click('#feedback .reflink')
        check('R5 答對回饋的「📖 指令說明」直接開到該指令', page.is_visible('#ref-overlay') and page.evaluate('document.getElementById("ref-dmesg-xid").open'))
        page.keyboard.press('Escape')
        check('R5 Esc 關閉指令說明', not page.is_visible('#ref-overlay'))
        page.click('#actions .action[data-id="drain"] ~ .refbtn')
        check('R5 按鈕旁的 ℹ 開到對應指令（drain）', page.is_visible('#ref-overlay') and page.evaluate('document.getElementById("ref-drain").open') and '止血' in page.evaluate('document.querySelector("#ref-drain").closest(".refcat").dataset.cat'))
        txt = page.evaluate('document.getElementById("ref-drain").textContent')
        check('R5 指令說明含：做什麼／什麼時候用（含會用到的題目）／輸出看哪裡／常見誤用', all(k in txt for k in ['它在做什麼', '什麼時候用', '會用到的題目', 'Xid 79', 'IB', '輸出要看哪裡', '常見誤用或風險']), txt[:80])
        page.click('#btn-ref-close')
        page.click('#btn-ref')
        n_all = page.locator('#ref-list .refitem').count()
        check('R5 頁首「📖 指令說明」可隨時開啟：列出 40 條以上、分 6 類', page.is_visible('#ref-overlay') and n_all >= 40 and page.locator('#ref-list .refcat').count() == 6, n_all)
        page.fill('#ref-search', 'ibstat')
        n_hit = page.locator('#ref-list .refitem:not([hidden])').count()
        check('R5 搜尋 ibstat：只剩相關條目、且自動展開', 1 <= n_hit < n_all and page.locator('#ref-list .refitem:not([hidden])[open]').count() == n_hit, n_hit)
        page.fill('#ref-search', 'zzzz不存在')
        check('R5 搜尋不到：顯示找不到', page.locator('#ref-list .refnone').is_visible() and page.locator('#ref-list .refitem:not([hidden])').count() == 0)
        page.fill('#ref-search', ''); page.click('#btn-ref-close')
        check('R5 指令說明沒有 undefined／NaN', not page.evaluate('/undefined|NaN|\\[object/.test(document.getElementById("ref-list").textContent)'))
        miss = page.evaluate("""() => { const bad = []; const ids = new Set(HPC_CMDS.map(c => c.id)); for (const t of Object.keys(HPC_INCIDENTS)) { const r = HPC_GUIDE.ref[t]; if (!r) { bad.push(t); continue; } for (const v of Object.values(r)) if (!ids.has(v)) bad.push(t + ':' + v); } return bad; }""")
        check('R5 每個事件的按鈕對應都指向存在的指令說明', not miss, miss)
        run_solution(page, inc)
        check('R5 結案的標準流程每一步都有理由與「看哪裡」', page.locator('#feedback ol.steps .why').count() == 5 and page.locator('#feedback ol.steps .look').count() == 5)
        # P0-1：太早 RESUME 不算完成、要重做
        fresh(page, base, 5)
        inc = page.evaluate("HPC.spawn('IB', 'gpu09')"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['drain', 'resume']: act(page, a)
        check('IB 沒驗證就 RESUME：已執行但不記完成（要驗證後重做）', not inc_of(page, inc, 'i.done.has("resume")') and st(page, 'penalties') >= 1)
        run_solution(page, inc)
        check('IB 補做驗證與 RESUME 後解決', inc not in open_incident_ids(page))
        # CDU：先降功耗止血生效；倒數與優先度；CDU/UPS 互動
        fresh(page, base, 11)
        for _ in range(3): page.click('#btn-wait')
        pw = page.evaluate("HPC.spawn('POWER')"); inc = page.evaluate("HPC.spawn('CDU')")
        check('事件清單 CDU 置頂並顯示熱關機倒數', 'CDU' in page.inner_text('#incidents .incident >> nth=0') and '熱關機' in page.inner_text('#incidents .incident >> nth=0'))
        check('CDU 事件出現時日誌有熱關機預警', '熱關機' in page.inner_text('#log'))
        page.click(f'.incident[data-inc="{inc}"]'); act(page, 'pl500')
        check('CDU 一開始就先 pl500（沒做 redfish）：立刻生效、零扣分', st(page, 'power.pl') == 500 and st(page, 'penalties') == 0)
        act(page, 'redfish'); act(page, 'pump')
        check('UPS 維護期間 CDU 維持降載即可結案（不必調回 700W）', inc not in open_incident_ids(page) and st(page, 'power.pl') == 500 and st(page, 'penalties') == 0)
        # UPS 維護期間硬把功耗上限調回 700W → 被警告
        fresh(page, base, 11)
        for _ in range(3): page.click('#btn-wait')
        pw = page.evaluate("HPC.spawn('POWER')"); inc = page.evaluate("HPC.spawn('CDU')"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['redfish', 'pl500', 'pl700']: act(page, a)
        check('UPS 維護期間把 pl 調回 700W：被警告（回饋提到 UPS）、扣分一次', 'UPS' in page.inner_text('#feedback') and st(page, 'penalties') == 1)
        # XID94：不是黑洞；reboot ASAP 等 job 跑完；重開後要驗證
        fresh(page, base, 11)
        for _ in range(14): page.click('#btn-wait')
        inc = page.evaluate("HPC.spawn('XID94', 'gpu05')")
        check('XID94 不會把節點變成黑洞', node_of(page, 'gpu05', 'n.fault') is None and node_of(page, 'gpu05', '(n.blackhole || 0)') == 0)
        page.click(f'.incident[data-inc="{inc}"]')
        for a in ['dmesg', 'remap']: act(page, a)
        busy, failed0 = node_of(page, 'gpu05', '!!n.jobId'), st(page, 'jobs.failed')
        act(page, 'reboot')
        check('scontrol reboot ASAP：節點先 DRAIN；有 job 時等它跑完、不殺 job、不立刻重開',
              busy and node_of(page, 'gpu05', 'n.drain') and node_of(page, 'gpu05', '!!n.rebootReq') and st(page, 'jobs.failed') == failed0 and node_of(page, 'gpu05', 'HPC.state.tick >= n.rebootUntil'), f'busy={busy}')
        act(page, 'remap2')
        check('重開完成前驗證指令不算數（虛線、不扣分）', not inc_of(page, inc, 'i.done.has("remap2")') and st(page, 'penalties') == 0)
        act(page, 'resume')
        check('沒驗證就 RESUME：扣分且不記完成', not inc_of(page, inc, 'i.done.has("resume")') and st(page, 'penalties') == 1)
        run_solution(page, inc)
        check('XID94 驗證後 RESUME 結案', inc not in open_incident_ids(page))
        # XID95：reboot 不判錯；failure flag → field diag → RMA
        fresh(page, base, 5)
        inc = page.evaluate("HPC.spawn('XID95', 'gpu03', {fail: false})"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['dmesg', 'remap']: act(page, a)
        check('XID95-A：Remapping Failure: No', 'Failure Occurred        : No' in page.inner_text('#terminal'))
        run_solution(page, inc)
        check('XID95-A：reboot（reset）→ 驗證 → RESUME 零扣分', inc not in open_incident_ids(page) and st(page, 'penalties') == 0, st(page, 'penalties'))
        inc = page.evaluate("HPC.spawn('XID95', 'gpu04', {fail: true})"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['dmesg', 'remap']: act(page, a)
        check('XID95-B：Remapping Failure: Yes', 'Failure Occurred        : Yes' in page.inner_text('#terminal'))
        p0 = st(page, 'penalties'); act(page, 'drain'); act(page, 'rma')
        check('XID95-B：沒做 Field Diagnostic 就 RMA → 扣分一次', st(page, 'penalties') == p0 + 1 and 'Field Diagnostic' in page.inner_text('#feedback'))
        run_solution(page, inc)
        check('XID95-B：補上 Field Diagnostic 後結案', inc not in open_incident_ids(page))
        # Ceph：safe-to-destroy 要等 backfill；destroy 為標準答案；--yes-i-really-mean-it 是陷阱
        fresh(page, base, 11)
        inc = page.evaluate("HPC.spawn('CEPH_DISK')"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['detail', 'smart', 'out', 'safe']: act(page, a)
        check('out 後馬上 safe-to-destroy → EBUSY（不算完成、不扣分）', 'EBUSY' in page.inner_text('#terminal') and not inc_of(page, inc, 'i.done.has("safe")') and st(page, 'penalties') == 0)
        sol = page.evaluate(f'HPC.solution({inc})')
        check('標準答案是 destroy（不含 --yes-i-really-mean-it）；帶旗標的 purge 只是陷阱', 'destroy' in sol and 'purge' not in sol and '--yes-i-really-mean-it' not in page.inner_text('#actions .action[data-id="destroy"]') and '--yes-i-really-mean-it' in page.inner_text('#actions .action[data-id="purge"]'), sol)
        run_solution(page, inc)
        check('Ceph 壞碟：等 backfill → destroy 結案、零扣分', inc not in open_incident_ids(page) and st(page, 'penalties') == 0)
        inc = page.evaluate("HPC.spawn('CEPH_DAEMON')"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['detail', 'smart', 'out']: act(page, a)
        check('Ceph daemon 版 out：小扣分（可以更好），不是錯誤', st(page, 'penalties') == 1 and '可以更好' in page.inner_text('#feedback'))
        run_solution(page, inc)
        # SLURMD 不必 ping
        inc = page.evaluate("HPC.spawn('SLURMD')"); page.click(f'.incident[data-inc="{inc}"]')
        p0 = st(page, 'penalties'); sol = page.evaluate(f'HPC.solution({inc})'); run_solution(page, inc)
        check('SLURMD 不 ping 也能結案（ping 不在標準流程）', inc not in open_incident_ids(page) and 'ping' not in sol and st(page, 'penalties') == p0, sol)
        # HUNG 的解說不再說 requeue 會從 checkpoint 續跑
        inc = page.evaluate("HPC.spawn('HUNG')"); run_solution(page, inc)
        check('HUNG 解說：requeue 只是重新排隊，是否續跑看使用者腳本', '看使用者的腳本' in page.inner_text('#feedback'))
        # UI：指令立即執行的說明、每個按鈕都有時間成本
        inc = page.evaluate("HPC.spawn('IB')"); page.click(f'.incident[data-inc="{inc}"]')
        check('指令區說明「按下去就立刻執行／有陷阱」', '立刻執行' in page.inner_text('#act-title') and '陷阱' in page.inner_text('.legend'))
        check('每個指令按鈕都顯示所需時間', all('分鐘' in t for t in page.locator('#actions .action').all_inner_texts()))
        act(page, 'ibstat'); act(page, 'verify')
        check('尚未生效的驗證指令外觀不同於完成（虛線 notyet）', page.locator('#actions .action[data-id="verify"].notyet').count() == 1 and page.locator('#actions .action[data-id="ibstat"].done').count() == 1)

        # 5c. 回歸：HUNG 事件 scancel -u → requeue → State=DOWN 不可丟例外；隨機亂點不可有例外／NaN
        fresh(page, base, 11)
        for _ in range(14): page.click('#btn-wait')
        inc = page.evaluate("HPC.spawn('HUNG')"); page.click(f'.incident[data-inc="{inc}"]')
        for a in ['scanceluser', 'requeue', 'down']: act(page, a)  # 與 review 的 repro6 相同順序
        check('HUNG：scancel -u → requeue → State=DOWN 不會當掉，遊戲可繼續', st(page, 'tick') > 0 and not page.evaluate('/NaN|undefined/.test(document.body.innerText)'))
        page.click('#btn-wait')
        FUZZ = """(seed) => { let r = seed * 7919; const R = () => { r = (r * 1103515245 + 12345) & 0x7fffffff; return r / 0x7fffffff }; const S = HPC.state;
          for (let t = 0; t < 250 && !S.over; t++) {
            if (S.incidents.length && R() < 0.8) { const inc = S.incidents[Math.floor(R() * S.incidents.length)]; HPC.select(inc.id); const a = inc.actions[Math.floor(R() * inc.actions.length)];
              document.querySelector('#actions .action[data-id="' + a.id + '"]').click(); }
            else document.querySelector('#btn-wait').click();
            const ids = new Set(S.jobs.running.map(j => j.id)); const orphan = S.nodes.some(n => n.jobId && !ids.has(n.jobId));
            if (![S.score, S.sla, S.cool.supply].every(Number.isFinite) || S.sla < 0 || S.sla > 100.0001 || orphan) return 'invariant tick=' + S.tick;
            if (/NaN|undefined|\\[object/.test(document.body.innerText)) return 'DOM NaN/undefined';
          } return ''; }"""
        bad, n_over = [], 0
        for seed in range(1, 41):
            n_err = len(errors)
            fresh(page, base, seed)
            res = page.evaluate(FUZZ, seed)
            if len(errors) > n_err: res = res or ('例外: ' + errors[-1][:80])
            if res: bad.append(f'seed {seed}: {res}')
        check('隨機亂點 40 局：無例外、無 NaN、狀態不變式成立', not bad, '; '.join(bad)[:200])

        # 6. 難度隨時間上升 + 7. Game Over
        fresh(page, base, 3); page.evaluate('HPC.setAutoSpawn(true)')
        check('起始 Lv.1', page.inner_text('#level') == '1')
        for _ in range(4): page.click('#btn-wait6')
        check('24 tick（2 小時）後 Lv.2', page.inner_text('#level') == '2', page.inner_text('#level'))
        check('日誌提示難度提升', '難度提升' in page.inner_text('#log'))
        check('有隨機事件發生', st(page, 'nextInc') > 1, st(page, 'nextInc') - 1)
        # 開一個有事件的畫面截圖：選一個事件並跑一個診斷指令
        ids = open_incident_ids(page)
        if ids:
            page.click(f'.incident[data-inc="{ids[0]}"]')
            diag = page.evaluate(f"HPC.state.incidents.find(i=>i.id=={ids[0]}).actions.find(a=>a.kind==='diag').id")
            page.click(f'#actions .action[data-id="{diag}"]')
        page.screenshot(path=f'{SHOT_DIR}/{tag}_gameplay.png', full_page=False)
        n = 0
        while not page.is_visible('#gameover') and n < 120:
            page.click('#btn-wait6'); n += 1
        check('放置不管最終 Game Over', page.is_visible('#gameover'), f'{n} 次等待')
        reason = page.inner_text('#go-reason')
        check('顯示結束原因', len(reason) > 5, reason[:60])
        check('Game Over 列出未解決事件的標準流程（每步附理由）', st(page, 'incidents.length') == 0 or ('還沒解決的事件' in page.inner_text('#go-sol') and page.locator('#go-sol .why').count() > 0))
        best = page.evaluate("JSON.parse(localStorage.getItem('hpc-oncall-sim:best'))")
        check('最高分寫入 localStorage', best is not None and 'score' in best, best)
        check('結束畫面顯示最高分', '最高分' in page.inner_text('#go-best'))
        page.screenshot(path=f'{SHOT_DIR}/{tag}_gameover.png')
        page.click('#btn-restart')
        check('再來一局重置', not page.is_visible('#gameover') and st(page, 'tick') == 0 and page.inner_text('#best') != '—')
        check('全程無 console 錯誤', not errors, '; '.join(errors)[:300])

        # ---- QA 補測：多 seed 完整局、壞掉的 localStorage、鍵盤焦點、手機尺寸 ----
        INV = """() => { const S = HPC.state, bad = [];
          if (!Number.isFinite(S.score)) bad.push('score'); if (!Number.isFinite(S.sla) || S.sla < 0 || S.sla > 100.0001) bad.push('sla ' + S.sla);
          if (S.spares.gpu < 0 || S.spares.disk < 0) bad.push('spares'); if (!Number.isFinite(S.cool.supply)) bad.push('supply');
          const ids = new Set(S.jobs.running.map(j => j.id)); S.nodes.forEach(n => { if (n.jobId && !ids.has(n.jobId)) bad.push('orphan ' + n.name); });
          const t = document.body.innerText; if (/NaN|undefined|\\[object/.test(t)) bad.push('DOM 含 NaN/undefined'); return bad; }"""
        errors.clear()
        for seed in [101, 102, 103, 104, 105, 106]:
            page.goto(f'{base}?seed={seed}'); page.click('#btn-start')
            problems, steps = set(), 0
            while not st(page, 'over') and steps < 300:
                steps += 1
                ids = open_incident_ids(page)
                if ids:  # 用 DOM click（遊戲中途結束時，遮罩會擋住 Playwright 的真實點擊）
                    page.evaluate(f'document.querySelector(\'.incident[data-inc="{ids[0]}"]\').click()')
                    for _g in range(30):  # 每做完一步重新讀取標準流程（XID79 復發後會改走 RMA）
                        todo = page.evaluate(f'(() => {{ const i = HPC.state.incidents.find(x => x.id == {ids[0]}); return i && !HPC.state.over ? HPC.solution({ids[0]}).filter(a => !i.done.has(a)) : [] }})()')
                        if not todo: break
                        aid = todo[0]
                        page.evaluate(f'(() => {{ for (let k = 0; k < 120; k++) {{ const i = HPC.state.incidents.find(x => x.id == {ids[0]}); if (!i || i.done.has("{aid}") || HPC.state.over) break; const b = document.querySelector(\'#actions .action[data-id="{aid}"]\'); if (!b) break; b.click() }} }})()')
                        page.evaluate(f'(() => {{ for (let k = 0; k < 120; k++) {{ const i = HPC.state.incidents.find(x => x.id == {ids[0]}); if (!i || i.done.has("{aid}") || HPC.state.over) break; const b = document.querySelector(\'#actions .action[data-id="{aid}"]\'); if (!b) break; b.click() }} }})()')
                else:
                    page.evaluate('document.querySelector("#btn-wait6").click()')
                problems.update(page.evaluate(INV))
            check(f'seed={seed} 完整一局（解題 bot 玩到結束）不變式成立、無 NaN/undefined', st(page, 'over') and not problems and st(page, 'penalties') == 0, f'tick={st(page, "tick")} 解決={st(page, "resolved")} {sorted(problems)[:2]}')
        check('多 seed 完整局無 console 錯誤', not errors, '; '.join(errors)[:200])

        for v in ['5', '"abc"', '[]', '{}', '{"score":"x"}']:
            page.goto(f'{base}?seed=3'); page.evaluate('v => localStorage.setItem("hpc-oncall-sim:best", v)', v); page.goto(f'{base}?seed=3')
            txt = page.inner_text('#start-best'); page.click('#btn-start')
            while not st(page, 'over'): page.click('#btn-wait6')
            txt += page.inner_text('#go-best') + page.inner_text('#best')
            check(f'壞掉的最高分紀錄 {v} 不會顯示 undefined/NaN', not any(w in txt for w in ['undefined', 'NaN', 'null', '目前最高分：x']), txt[:80])
        page.evaluate('localStorage.clear()')

        for label, script in [('setItem 丟例外（無痕／配額滿）', 'Storage.prototype.setItem = function () { throw new DOMException("quota", "QuotaExceededError") }'),
                              ('localStorage 被封鎖', 'Object.defineProperty(window, "localStorage", { get() { throw new DOMException("denied", "SecurityError") } })')]:
            c2 = br.new_context(); p2 = c2.new_page(); pe2 = []
            p2.on('pageerror', lambda e: pe2.append(str(e)[:60])); p2.add_init_script(script)
            p2.goto(f'{base}?seed=3'); p2.click('#btn-start')
            n = 0
            while not st(p2, 'over') and n < 100: p2.click('#btn-wait6'); n += 1
            check(f'{label}：仍顯示 Game Over 畫面', p2.is_visible('#gameover') and not pe2, f'{pe2[:1]}')
            p2.click('#btn-restart'); check(f'{label}：可以再玩一局', st(p2, 'tick') == 0 and not p2.is_visible('#gameover'))
            c2.close()

        c3 = br.new_context(viewport={'width': 1280, 'height': 900}); p3 = c3.new_page()
        p3.goto(f'{base}?seed=7'); p3.click('#btn-start'); p3.evaluate('HPC.setAutoSpawn(false)')
        inc = p3.evaluate("HPC.spawn('SLURMD')")
        p3.focus(f'.incident[data-inc="{inc}"]'); p3.keyboard.press('Enter')
        check('鍵盤：Enter 選事件後焦點仍在該事件按鈕', p3.evaluate('document.activeElement.classList.contains("incident")'))
        p3.focus('#actions .action >> nth=0'); aid = p3.evaluate('document.activeElement.dataset.id'); p3.keyboard.press('Enter')
        check('鍵盤：Enter 執行指令後焦點仍在同一個指令按鈕', p3.evaluate('document.activeElement.dataset.id') == aid, aid)
        c3.close()

        c4 = br.new_context(viewport={'width': 375, 'height': 812}, is_mobile=True, has_touch=True); p4 = c4.new_page()
        p4.goto(f'{base}?seed=7'); w0 = p4.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
        p4.click('#btn-start'); p4.evaluate('HPC.setAutoSpawn(false)'); p4.evaluate("HPC.spawn('CEPH_DISK')"); p4.evaluate("HPC.spawn('IB')")
        w1 = p4.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
        while not st(p4, 'over'): p4.click('#btn-wait6')
        dlg = p4.evaluate('(() => { const d = document.querySelector("#gameover .dialog").getBoundingClientRect(); return [d.top, d.bottom, innerHeight] })()')
        check('手機尺寸 375×812：無橫向捲動、結束畫面完整可見', w0 == 0 and w1 == 0 and dlg[0] >= 0 and dlg[1] <= dlg[2], f'{w0} {w1} {dlg}')
        c4.close()
        br.close()

for i, b in enumerate(sys.argv[1:]):
    run(b if b.endswith('/') else b + '/', 'sub' if i else 'root')
fails = [r for r in results if not r[1]]
print(f'\n總計 {len(results)} 項，失敗 {len(fails)} 項')
sys.exit(1 if fails else 0)
