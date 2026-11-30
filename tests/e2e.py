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
    page.click(f'.incident[data-inc="{inc_id}"]')
    for aid in page.evaluate(f'HPC.solution({inc_id})'):
        page.click(f'#actions .action[data-id="{aid}"]')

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
        inc = page.evaluate("HPC.spawn('XID79')")
        page.click(f'.incident[data-inc="{inc}"]'); page.click('#actions .action[data-id="dmesg"]')
        p0 = st(page, 'penalties'); page.click('#actions .action[data-id="cycle"]')
        check('沒 drain 就重開 → 懲罰', st(page, 'penalties') == p0 + 1 and 'drain' in page.inner_text('#feedback'))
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
        best = page.evaluate("JSON.parse(localStorage.getItem('hpc-oncall-sim:best'))")
        check('最高分寫入 localStorage', best is not None and 'score' in best, best)
        check('結束畫面顯示最高分', '最高分' in page.inner_text('#go-best'))
        page.screenshot(path=f'{SHOT_DIR}/{tag}_gameover.png')
        page.click('#btn-restart')
        check('再來一局重置', not page.is_visible('#gameover') and st(page, 'tick') == 0 and page.inner_text('#best') != '—')
        check('全程無 console 錯誤', not errors, '; '.join(errors)[:300])
        br.close()

for i, b in enumerate(sys.argv[1:]):
    run(b if b.endswith('/') else b + '/', 'sub' if i else 'root')
fails = [r for r in results if not r[1]]
print(f'\n總計 {len(results)} 項，失敗 {len(fails)} 項')
sys.exit(1 if fails else 0)
