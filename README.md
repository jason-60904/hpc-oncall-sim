# 🖥️ HPC 值班模擬器（H200 Cluster On-Call）

在瀏覽器裡當一晚 GPU 叢集的值班工程師。處理 GPU XID、Slurm、Ceph、液冷 CDU、InfiniBand、電力事件，選對**真實的排障指令**才能保住 SLA。每次解決事件後都有繁中解說，告訴你為什麼這樣做是對的。

純靜態 HTML5 + CSS + vanilla JS，沒有建置步驟、沒有外部相依，所有路徑都是相對路徑（可直接放在 GitHub Pages 的子路徑下）。

## 怎麼玩

1. 按「開始值班」。時間從 22:00 開始，**會改變系統的指令（DRAIN、重開、RESUME 等）經過 5 分鐘；只是查看狀態、不改任何東西的唯讀指令（例如 `dmesg`、`nvidia-smi`）經過 2.5 分鐘**（按鈕上有標示；例外：Field Diagnostic 要 15 分鐘）；按一次「等待」經過 5 分鐘（回合制）。
2. 右上「事件」區出現告警時，點選事件，下方會列出可以執行的指令（順序已打亂；每個按鈕附一句白話說明）。事件卡和指令區會顯示「標準流程 x/y」進度；做對一步，下方會說明為什麼、下一步是哪一類動作；卡住可以按「💡 提示」（-20 分）。做對時會說明「為什麼對、輸出要看哪裡、下一步是哪一類」。每個指令按鈕旁的 ℹ、以及頁首的「📖 指令說明」，列出遊戲裡每個指令的用途、什麼時候用、輸出看哪裡、常見誤用（可搜尋；內容在 `js/guide-cmds.js`）。第一次玩可以在開始畫面勾「新手模式」：第一個事件固定是 XID 79，指令照順序排列（網址加 `?tutorial=1` 也可以）。
3. 一般流程：**先止血（DRAIN、降功耗，隨時可做、不用等診斷）→ 診斷（唯讀指令）→ 修復 → 驗證 → 最後才放行（RESUME）**。
   - 指令是**點了就立刻執行**，不是勾選答案；清單裡**有陷阱選項，不是每個都要執行**。按鈕上有標示所需時間。
   - 指令一律真的生效，終端機輸出與實際狀態一致。順序不佳（例如沒 DRAIN 就重開、沒驗證就 RESUME）或做了破壞性操作（例如 destroy／purge 健康的 OSD）會扣 SLA 與分數；**同一個原因只扣一次**，重複點同一個指令不會再扣。
   - 按鈕顏色：綠色 ✓ 完成、紅色 ✗ 已執行但被扣分、黃色 ⚠ 可以更好、虛線 … 還沒生效（例如驗證指令太早做，不扣分）。
   - 同時有多件事時，事件清單依優先度排序；CDU 冷卻故障會顯示熱關機倒數，要最優先處理。
   - 處理完成會顯示 ✅ 和解說，可以展開「標準處理流程」複習。
4. 叢集裡的 job 一直在跑，每個 tick 會產生分數；節點被 DRAIN 或掛掉就少賺。
5. 時間每 2 小時難度 +1：事件更頻繁、可同時發生更多起、未處理事件扣 SLA 更快。撐到 08:00 交班 +2000 分，之後是無盡模式。

### 資源與規則

| 項目 | 說明 |
|---|---|
| 節點 | 12 台 HGX H200（共 96 GPU）。狀態 IDLE / ALLOC / DRAIN / DOWN / REBOOT |
| 黑洞節點 | GPU 或 IB 故障但沒 DRAIN 的節點，Slurm 會一直把 job 派上去然後立刻失敗 |
| 電力 | 平常上限 130 kW；GPU 功耗上限 700 W，可用 `nvidia-smi -pl` 調降 |
| 冷卻 | CDU-1 液冷，供水溫度 ≥ 45°C 會熱關機 |
| 備品 | H200 ×1、NVMe ×1。沒有備品時 RMA 要等原廠寄件（2 小時） |
| SLA | 滾動 SLA。未解決事件持續扣，平安時慢慢回升 |

**Game Over**：SLA < 90%、冷卻液供水 ≥ 45°C、或同時 ≥ 6 台節點失效（DOWN / 故障未處理 / 等 RMA）。最高分存在瀏覽器 `localStorage`（`hpc-oncall-sim:best`）。

## 事件類型（10 種）

| 事件 | 重點 | 標準處理流程 |
|---|---|---|
| GPU XID 79（GPU 掉出 PCIe） | 軟體重置無效，需要冷開機；等開機完成再驗證。開機後若復發 → 保持 DRAIN、開 RMA | `scontrol update ... State=DRAIN` → `dmesg -T \| grep -i xid` → `ipmitool ... chassis power cycle`（節點 REBOOT 約 10 分鐘，期間按「等待」）→ `nvidia-smi` 驗證 → `scontrol update ... State=RESUME`（復發時改為開 RMA 換卡） |
| GPU XID 94（contained ECC） | 只有當時那個 job 失敗，節點仍可排程；Row remap pending、未失敗 → 挑時間重開 | `dmesg` → `nvidia-smi -q -d ROW_REMAPPER -i N` → `scontrol reboot ASAP nextstate=DOWN ...`（先 DRAIN、等 job 跑完才重開）→ 重開後再查 ROW_REMAPPER → RESUME |
| GPU XID 95（uncontained ECC） | 官方處置是 reset GPU。看 Remapping Failure flag 分兩種：No → 重開後驗證再 RESUME；Yes → 保持 DRAIN，Field Diagnostic 驗證後才 RMA | A：`dmesg` → `ROW_REMAPPER` → `scontrol reboot ASAP nextstate=DOWN ...` → 再查 `ROW_REMAPPER` → RESUME；B：`dmesg` → `ROW_REMAPPER` → DRAIN → Field Diagnostic → 換備品並開 RMA |
| 節點 Not responding | slurmd 被 OOM killer 殺掉，機器本身活著 | `systemctl status slurmd` → `systemctl restart slurmd` → `scontrol show node`（確認重新註冊）→ RESUME（`ping` 只是參考，不必要） |
| CDU 泵浦故障 | 溫度持續上升，最危險（約 35 分鐘熱關機，有倒數） | `pdsh ... nvidia-smi -pl 500`（止血，立刻做）→ Redfish 查 Pump → 廠務切備援泵 → `nvidia-smi -pl 700`（若同時 UPS 維護，維持降載到維護結束） |
| Ceph OSD down（daemon） | SMART PASSED → 只要重啟 | `ceph health detail` → `smartctl -H` → `systemctl restart ceph-osd@13` → `ceph -s` |
| Ceph OSD down（硬碟壞） | SMART FAILED → 移除換碟 | `ceph health detail` → `smartctl -H` → `ceph osd out` → 等 backfill 完成，`ceph osd safe-to-destroy`（未完成前回 EBUSY）→ `ceph osd destroy 13`（換碟；不要加 `--yes-i-really-mean-it`，它會跳過安全檢查；較舊版 Ceph 指令列會要求帶這個旗標） |
| Job hang | GPU 0%、NCCL watchdog timeout | `nvidia-smi --query-gpu=...` → `tail` job log → `scontrol requeue <jobid>`（只是重新排隊，是否從 checkpoint 續跑看使用者腳本；`scancel` 並通知使用者也可接受） |
| InfiniBand 抖動 | Physical state: Polling = 實體層問題 | DRAIN（止血）→ `ibstat mlx5_3` → 重新插拔光模組 → `ibstat` 確認 Active → RESUME |
| 電力超限 | UPS 維護，上限降為 110 kW | `pdsh ... nvidia-smi -pl 500`（止血）→ `ipmitool dcmi power reading` 確認 |

兩種 Ceph 事件、XID 94 / 95 的告警與指令選單刻意做成一樣，必須靠診斷輸出判斷該怎麼處理（XID 95 還會隨機分成「reset 後恢復」與「failure flag 已設」兩種）。`scontrol reboot` 需要在 slurm.conf 設好 `RebootProgram`。

環境假設：Slurm 23.11、NVIDIA driver 550、Rocky Linux 9、Ceph 套件版（`ceph-osd@<id>` systemd unit；cephadm 部署則用 `ceph orch daemon restart osd.<id>`）。所有輸出都是模擬，數值不代表真實系統。

## 本機執行

```bash
cd hpc-oncall-sim
python3 -m http.server 8000
# 打開 http://localhost:8000/
```

網址加 `?seed=123` 可以固定亂數，重現同一局。

## 測試

需要 Python Playwright（`pip install playwright && python -m playwright install chromium`）。

```bash
# 根目錄
python3 -m http.server 8811 &
# 模擬 GitHub Pages 子路徑：在上一層目錄開 server
(cd .. && python3 -m http.server 8812) &
python3 tests/e2e.py http://localhost:8811/ http://localhost:8812/hpc-oncall-sim/
```

測試內容：載入無 console 錯誤與 4xx、開始遊戲、正確解決事件（分數上升、事件清除、顯示解說）、錯誤操作（扣 SLA／分數、事件升級）、順序錯誤懲罰、10 種事件都能用標準流程解決、時間推進後難度上升、放置不管會 Game Over、最高分寫入 localStorage、重新開始。截圖存到 `SHOT_DIR`（預設 `/tmp`）。

## 檔案

```
index.html          介面
css/style.css       樣式
js/incidents.js     事件定義：指令、模擬輸出、正確流程、繁中解說
js/game.js          遊戲引擎（排程、電力、冷卻、計分、難度）與畫面
tests/e2e.py        Playwright 端對端測試
```

非官方教學遊戲。指令與輸出格式參考 NVIDIA（XID、nvidia-smi）、SchedMD Slurm、Ceph、ipmitool、smartmontools、InfiniBand diags 的公開文件。
