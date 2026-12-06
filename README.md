# code-win

Claude Code 的 `/code` 指令（Windows 版）：在 VS Code 開啟目錄，可帶路徑或模糊比對目錄名稱。指令在本機執行，不呼叫模型，對話進行中也能立即送出。

對應 macOS 上的 [vscode-open-command](https://github.com/ayii0111/vscode-open-command)。

## 需求

- Windows 10 x64 以上
- [Claude Code](https://docs.claude.com/en/docs/claude-code)
- [VS Code](https://code.visualstudio.com/)（使用者安裝或系統安裝都可以，不一定要把 `code` 加進 PATH）
- 選用：[fd](https://github.com/sharkdp/fd)（`winget install sharkdp.fd`），名稱搜尋會快很多

## 安裝

一鍵安裝：

```powershell
irm https://raw.githubusercontent.com/ayii0111/code-win/main/install.ps1 | iex
```

或先下載、檢視內容後再執行：

```powershell
irm https://raw.githubusercontent.com/ayii0111/code-win/main/install.ps1 -OutFile install.ps1
# 使用者自行檢視內容
.\install.ps1
```

也可以在 Claude Code 中直接安裝：`/plugin install vscode-open-command-win --marketplace ayii0111/code-win`

安裝後重開 Claude Code，或在其中執行 `/reload-plugins`。重新執行安裝指令即可更新。

## 移除

```powershell
irm https://raw.githubusercontent.com/ayii0111/code-win/main/uninstall.ps1 | iex
```

## 用法

| 指令 | 行為 |
| --- | --- |
| `/code` | 開啟當前 session 目錄 |
| `/code <path>` | 開啟該路徑（相對路徑、`~\…`、`C:\…`，`\` 或 `/` 都可以） |
| `/code <name>` | 路徑不存在時，在搜尋範圍內比對目錄名稱：唯一匹配直接開啟；2–4 個跳出選單；更多則列出清單 |
| `/code include [path]` | 加入搜尋範圍（不帶路徑 = 當前目錄） |
| `/code include -l` ／ `-r [編號\|路徑]` | 列出／移除搜尋範圍 |
| `/code exclude <name\|path>` | 加入排除清單：名稱（任何層級同名都排除）或路徑（排除整棵子目錄） |
| `/code exclude -l` ／ `-r [編號\|項目]` | 列出／移除排除清單 |

- 搜尋範圍以 `%USERPROFILE%` 往下 4 層為底；include 的目錄另外再往下 4 層，與它同一層但沒加入的目錄會自動排除
- 排除清單預設：`node_modules`、`vendor`、`dist`、`build`、`out`、`target`、`coverage`、`__pycache__`、`venv`、`env`、`AppData`、`OneDrive`
- 隱藏目錄（`.` 開頭）、`$` 開頭的系統目錄與連結（junction）不掃描
- 比對不分大小寫：名稱完全相同 → 開頭相同 → 包含 → 字母依序出現

## 與 macOS 版的差異

- 家目錄取 `USERPROFILE`；路徑一律以 `\` 顯示，比對不分大小寫
- 從 `code.cmd` 找出 `Code.exe` 與 `cli.js` 直接執行，不經過 `cmd.exe`，路徑含空白或特殊字元也能開啟
- 沒有 `fd` 時自行走訪目錄（Windows 沒有 `find`），有 15 秒上限
- 不能和 macOS 版同時安裝（兩者都註冊 `/code`）
