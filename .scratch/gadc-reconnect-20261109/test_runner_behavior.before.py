from pathlib import Path
import json
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
PRIVATE = ROOT.parent / ".private" / "gadc"
POWERSHELL = r"C:\Users\cy\AppData\Local\Microsoft\WindowsApps\pwsh.exe"


class RunnerBehaviorTests(unittest.TestCase):
    def test_color_counts_use_final_readback_and_preserve_unknown_as_null(self):
        self.run_powershell(r"""
            $collectorDirectory='mock';$runDate='20261016';$sheetName='20261016'
            $dailyRows=188;$weeklyRows=33
            function Write-RunLog { param([string]$Message) }
            function python { $global:LASTEXITCODE=0; $script:mockReport | ConvertTo-Json -Depth 8 -Compress }
            $daily=[pscustomobject]@{table='daily';sheet_name='20261016';status='verified';red_rows=2;yellow_rows=5;export_rows=188}
            $weekly=[pscustomobject]@{table='weekly';sheet_name='2026-M10W2';status='verified';red_rows=3;yellow_rows=30;export_rows=33}
            $script:mockReport=[pscustomobject]@{run_date='20261016';daily=$daily;weekly=$weekly}
            # Pre-validation numbers must not survive the final readback.
            $script:dailyRedRows=99;$script:weeklyRedRows=99
            Update-TableColorReadback -WeeklySheetName '2026-M10W2'
            if ($dailyRedRows -ne 2 -or $weeklyRedRows -ne 3 -or $weeklyYellowRows -ne 30) { throw 'tables mixed or stale counts reused' }
            if ($dailyColorCountsStatus -ne 'verified_readback' -or $weeklyColorCountsStatus -ne 'verified_readback') { throw 'missing verification status' }
            $daily.status='unverified';$daily.red_rows=$null;$daily.yellow_rows=$null
            Update-TableColorReadback -WeeklySheetName '2026-M10W2'
            if ($null -ne $dailyRedRows -or $dailyColorCountsStatus -ne 'unverified' -or $weeklyRedRows -ne 3) { throw 'unknown daily became zero or contaminated weekly' }
            # A verified zero is different from missing evidence.
            $daily.status='verified';$daily.red_rows=0;$daily.yellow_rows=7
            Update-TableColorReadback -WeeklySheetName '2026-M10W2'
            if ($dailyRedRows -ne 0 -or $dailyColorCountsStatus -ne 'verified_readback') { throw 'verified zero rejected' }
            $daily.export_rows=187
            Update-TableColorReadback -WeeklySheetName '2026-M10W2'
            if ($null -ne $dailyRedRows -or $null -ne $weeklyRedRows) { throw 'row-count mismatch accepted' }
            function python { $global:LASTEXITCODE=1; 'failed' }
            Update-TableColorReadback -WeeklySheetName '2026-M10W2'
            if ($null -ne $dailyRedRows -or $null -ne $weeklyRedRows) { throw 'read failure reused old counts' }
        """, worker_functions=("Update-TableColorReadback",))

    def run_powershell(self, script, worker_functions=(), daily_functions=()):
        setup = r"""
            Set-StrictMode -Version Latest
            $ErrorActionPreference = 'Stop'
            function Import-AstFunctions {
                param([string]$Path, [string[]]$Names)
                $tokens = $null; $errors = $null
                $ast = [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
                if ($errors.Count -gt 0) { throw "$Path has syntax errors: $errors" }
                foreach ($name in $Names) {
                    $definition = $ast.Find({ param($node)
                        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
                    }, $true)
                    if ($null -eq $definition) { throw "missing function $name" }
                    Invoke-Expression ($definition.Extent.Text -replace '^function ', 'function global:')
                }
                return $ast
            }
        """
        for filename, names, variable in (
            ("run-worker.ps1", worker_functions, "workerAst"),
            ("run-daily.ps1", daily_functions, "dailyAst"),
        ):
            path = str(PRIVATE / filename).replace("'", "''")
            ps_names = ",".join("'" + name + "'" for name in names)
            setup += f"\n${variable} = Import-AstFunctions -Path '{path}' -Names @({ps_names})\n"
        result = subprocess.run(
            [POWERSHELL, "-NoProfile", "-Command", setup + "\n" + script],
            capture_output=True, text=True, encoding="utf-8", check=False, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)

    def run_worker_fixture(self, mode, *, csv_exists=False, known_missing=False):
        """Execute the worker entry point against local fake IO, never a phone."""
        with tempfile.TemporaryDirectory(prefix="gadc-runner-behavior-") as tmp:
            workspace = Path(tmp)
            private = workspace / ".private" / "gadc"
            collector = workspace / "gadc"
            for path in (private / "status", collector / "plans", collector / "data"):
                path.mkdir(parents=True, exist_ok=True)
            date = "20261001"
            run_id = f"rank-{date}-01-mock"
            csv_path = collector / "data" / f"rank-{date}-01.csv"
            config = {"regions": ["Brazil"], "categories": ["Puzzle"], "top_n": 20,
                      "weekly_spreadsheet_url": "mock-weekly", "device_serial": "MOCK", "feishu_sheet_name": ""}
            (collector / "config.json").write_text(json.dumps(config), encoding="utf-8")
            (private / "config.json").write_text('{"spreadsheet_token":"mock"}', encoding="utf-8")
            (collector / "plans" / "daily-default.json").write_text("{}", encoding="utf-8")
            status = {"run_date": date, "status": "failed", "data_complete": False,
                      "run_id": run_id, "source_csv": str(csv_path)}
            if known_missing:
                status.update(status="known_missing", known_missing=True,
                              settlement_state="acknowledged", original_detail="preserved evidence")
            if csv_exists:
                csv_path.write_text("mock CSV; content is checked by mocked validator", encoding="utf-8")
                status.update(status="publish_pending", data_complete=True)
            status_path = private / "status" / f"{date}.json"
            original_status = json.dumps(status)
            status_path.write_text(original_status, encoding="utf-8")
            lark_path = workspace / "lark-cli.cmd"
            lark_path.write_text("@exit /b 99\n", encoding="utf-8")
            source = (PRIVATE / "run-worker.ps1").read_text(encoding="utf-8")
            source = source.replace("$workspace = 'F:\\ADB'", f"$workspace = '{workspace}'")
            source = source.replace("Local\\GADC-Worker", f"Local\\GADC-Worker-{workspace.name}")
            source = source.replace("$larkCliPath = 'C:\\Users\\cy\\AppData\\Roaming\\npm\\lark-cli.cmd'",
                                    f"$larkCliPath = '{lark_path}'")
            runner_path = workspace / "worker.ps1"
            runner_path.write_text(source, encoding="utf-8")
            calls_path = workspace / "calls.txt"
            mock = r"""
                $global:gadcMockCallsPath = '__CALLS__'
                function python {
                    $joined = $args -join ' '
                    Add-Content -LiteralPath $global:gadcMockCallsPath -Value $joined
                    $global:LASTEXITCODE = 0
                    if ($joined -match 'plan describe') {
                        '{"run_id":"__RUN_ID__","status":"failed","sheet_name":"20261001","group_count":1,"country_count":1,"category_count":1}'
                    }
                    elseif ($joined -match 'plan completeness') {
                        '{"found":true,"complete":true,"publishable":true,"accepted_with_gaps":false,"gap_groups":[],"rejected_groups":[],"completed_groups":1}'
                    }
                    elseif ($joined -match 'plan validate-export') { '{"found":true,"valid":true}' }
                    elseif ($joined -match 'plan state') { '{"status":"syncing"}' }
                    elseif ($joined -match 'feishu_sync.py') {
                        $global:LASTEXITCODE = 1
                        'GADC_SYNC_ERROR {"error":{"type":"authentication","message":"mock authorization required"}}'
                    }
                    else { throw ('unexpected device/data operation: ' + $joined) }
                }
                & '__RUNNER__' -RunDate 20261001 __MODE__ -SkipNotification
                exit $LASTEXITCODE
            """
            mock = (mock.replace("__CALLS__", str(calls_path)).replace("__RUN_ID__", run_id)
                    .replace("__RUNNER__", str(runner_path)).replace("__MODE__", mode))
            result = subprocess.run([POWERSHELL, "-NoProfile", "-Command", mock],
                                    capture_output=True, text=True, encoding="utf-8", timeout=30)
            saved = json.loads(status_path.read_text(encoding="utf-8-sig"))
            calls = calls_path.read_text(encoding="utf-8-sig") if calls_path.exists() else ""
            return result, saved, calls, status_path.read_text(encoding="utf-8-sig"), original_status

    def test_historical_missing_without_csv_never_collects_or_publishes(self):
        result, status, calls, _, _ = self.run_worker_fixture("-SettlementOnly")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(status["status"], "historical_missing")
        self.assertFalse(status["data_complete"])
        self.assertNotIn("network-check", calls)
        self.assertNotIn(" run ", calls)
        self.assertNotIn("feishu_sync.py", calls)

    def test_acknowledged_missing_day_is_preserved_without_operations(self):
        result, status, calls, text, original = self.run_worker_fixture("-SettlementOnly", known_missing=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(status["status"], "known_missing")
        self.assertEqual(text, original)
        self.assertEqual(calls, "")

    def test_historical_verified_csv_is_reused_without_device_operations(self):
        result, status, calls, _, _ = self.run_worker_fixture("-SettlementOnly", csv_exists=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(status["status"], "publish_pending")
        self.assertEqual(status["execution_mode"], "previous_day_settlement_csv")
        self.assertIn("plan completeness", calls)
        self.assertIn("plan validate-export", calls)
        self.assertIn("feishu_sync.py", calls)
        self.assertNotIn("network-check", calls)
        self.assertNotIn(" run ", calls)

    def test_explicit_old_run_date_is_rejected_before_any_operation(self):
        result, status, calls, _, _ = self.run_worker_fixture("")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("实时采集只能使用当天日期", result.stderr)
        self.assertEqual(calls, "")
        self.assertEqual(status["status"], "failed")

    def test_explicit_getapps_network_failure_reaches_bounded_recovery(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            $SettlementOnly=$false; $SkipNotification=$true; $maxRecoveryAttempts=3
            $collectionConfig=[pscustomobject]@{device_serial=''}
            $collectorDirectory=(Get-Location).Path; $collectorArguments=@('run')
            $script:deviceBlocked=$false; $script:deviceError=$null
            $script:mockCalls=0; $script:recoveries=0
            function Invoke-CollectionRecovery { param($Attempt,$Reason) $script:recoveries++ }
            function python {
                $script:mockCalls++
                if ($script:mockCalls -eq 1) {
                    $global:LASTEXITCODE=1
                    '错误：GetApps 页面显示网络错误，无法确认榜单首屏：俄罗斯/休闲游戏'
                }
                else {
                    $global:LASTEXITCODE=0
                    'GADC_RUN_RESULT {"complete":true,"publishable":true}'
                }
            }
            $result=Invoke-CollectorRun -Context 'mock'
            if ($script:mockCalls -ne 2 -or $script:recoveries -ne 1 -or -not $result.complete) {
                throw 'network error did not reach recovery and complete'
            }
            if (Test-RepairableCollectorFailure -Lines @('DEVICE_UI_BLOCKED GetApps 页面显示网络错误')) {
                throw 'network marker overrode device block'
            }
        """, worker_functions=("Invoke-CollectorRun", "Get-CollectorFailureSummary", "Test-RepairableCollectorFailure", "Assert-NoDeviceUiBlock"))

    def test_network_recovery_exits_clash_and_getapps_without_restarting_preflight(self):
        self.run_powershell(r"""
            $script:events = [System.Collections.Generic.List[string]]::new()
            $collectionConfig = [pscustomobject]@{
                device_serial = 'MOCK'
                clash_package = 'com.example.clash'
            }
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            function Resolve-ConfiguredAdb { 'mock-adb' }
            function Resolve-GetAppsPackage { 'com.example.getapps' }
            $collectorDirectory=(Get-Location).Path
            function python {
                $script:events.Add("python:$($args -join ' ')")
                $global:LASTEXITCODE = 0
                '{"clash_stopped":true,"vpn_connected":false}'
            }
            function Invoke-NetworkPreflight { param([string]$Context) $script:events.Add('network-preflight') }
            function Start-Sleep { param([int]$Seconds) $script:events.Add("sleep:$Seconds") }
            function mock-adb {
                $script:events.Add("adb:$($args -join ' ')")
                $global:LASTEXITCODE = 0
                if ($args -contains 'get-state') { 'device' }
            }

            Invoke-CollectionRecovery -Attempt 1 -Reason '错误：GetApps 页面显示网络错误，无法确认榜单首屏：俄罗斯/休闲游戏'
            $expected = @(
                'adb:-s MOCK get-state',
                'python:.\collector.py stop-clash --config .\config.json',
                'adb:-s MOCK shell am force-stop com.android.settings',
                'adb:-s MOCK shell am force-stop com.example.getapps',
                'sleep:2',
                'adb:-s MOCK shell monkey -p com.example.getapps 1',
                'sleep:5'
            )
            if (($script:events -join "`n") -ne ($expected -join "`n")) {
                throw ('network recovery order changed: ' + ($script:events -join ' | '))
            }
        """, worker_functions=("Resolve-ClashPackage", "Test-NetworkRecoveryReason", "Invoke-CollectionRecovery", "Assert-NoDeviceUiBlock"))

    def test_unverified_vpn_shutdown_stops_worker_recovery_before_getapps_restart(self):
        self.run_powershell(r"""
            $script:events = [System.Collections.Generic.List[string]]::new()
            $collectionConfig = [pscustomobject]@{device_serial='MOCK'}
            $collectorDirectory=(Get-Location).Path
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            function Resolve-ConfiguredAdb { 'mock-adb' }
            function Resolve-GetAppsPackage { throw 'must not restart GetApps after failed VPN stop' }
            function mock-adb { $global:LASTEXITCODE=0; 'device' }
            function python { $global:LASTEXITCODE=1; '网络恢复停止：VPN 断开未验证' }
            $caught=''
            try { Invoke-CollectionRecovery -Attempt 1 -Reason 'GetApps 页面显示网络错误' }
            catch { $caught=$_.Exception.Message }
            if ($caught -notmatch 'Clash 进程退出或 VPN 断开未验证') {throw 'unverified VPN shutdown was accepted'}
        """, worker_functions=("Test-NetworkRecoveryReason", "Invoke-CollectionRecovery", "Assert-NoDeviceUiBlock"))

    def test_recovery_does_not_repeat_network_preflight(self):
        self.run_powershell(r"""
            $script:events = [System.Collections.Generic.List[string]]::new()
            $collectionConfig = [pscustomobject]@{
                device_serial = 'MOCK'
                clash_package = 'com.example.clash'
            }
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            function Resolve-ConfiguredAdb { 'mock-adb' }
            function Resolve-GetAppsPackage { 'com.example.getapps' }
            function Invoke-NetworkPreflight { param([string]$Context) $script:events.Add('network-preflight') }
            function Start-Sleep { param([int]$Seconds) $script:events.Add("sleep:$Seconds") }
            function mock-adb {
                $script:events.Add("adb:$($args -join ' ')")
                $global:LASTEXITCODE = 0
                if ($args -contains 'get-state') { 'device' }
            }

            Invoke-CollectionRecovery -Attempt 1 -Reason '错误：页面找不到控件：休闲游戏'
            if (@($script:events | Where-Object { $_ -match 'force-stop com\.example\.clash' }).Count -ne 0) {
                throw 'non-network recovery force-stopped Clash'
            }
            if ($script:events -contains 'network-preflight') {
                throw ('non-network recovery order changed: ' + ($script:events -join ' | '))
            }
        """, worker_functions=("Resolve-ClashPackage", "Test-NetworkRecoveryReason", "Invoke-CollectionRecovery"))

    def test_device_blocked_does_not_retry_or_restart_getapps(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            function Invoke-CollectionRecovery { throw 'blocked device must not restart GetApps' }
            $SettlementOnly=$false; $SkipNotification=$true; $maxRecoveryAttempts=3
            $collectionConfig=[pscustomobject]@{device_serial=''}
            $collectorDirectory=(Get-Location).Path; $collectorArguments=@('run')
            $script:deviceBlocked=$false; $script:deviceError=$null; $script:mockCalls=0
            function python {
                $script:mockCalls++
                $global:LASTEXITCODE=1
                '错误：DEVICE_UI_BLOCKED: secure keyguard; 页面找不到控件'
            }
            $caught=''
            try { Invoke-CollectorRun -Context 'mock' } catch { $caught=$_.Exception.Message }
            if ($script:mockCalls -ne 1 -or -not $script:deviceBlocked) { throw 'device block retried or state missing' }
            if ($caught -notmatch 'DEVICE_UI_BLOCKED' -or -not $script:deviceError.requires_user_action) { throw 'device action detail lost' }
            if (Test-RepairableCollectorFailure -Lines @('DEVICE_UI_BLOCKED 页面找不到控件')) { throw 'blocked device is repairable' }
        """, worker_functions=("Invoke-CollectorRun", "Get-CollectorFailureSummary", "Test-RepairableCollectorFailure", "Assert-NoDeviceUiBlock"))

    def test_network_preflight_device_blocked_does_not_sleep_or_retry(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog {param([string]$Message)}
            function Start-Sleep {param([int]$Seconds) throw 'blocked network UI must not sleep/retry'}
            $collectionConfig=[pscustomobject]@{device_serial='MOCK'}
            $collectorDirectory=(Get-Location).Path;$maxRecoveryAttempts=3
            $script:mockCalls=0;$script:deviceBlocked=$false;$script:deviceError=$null
            function python {
                $script:mockCalls++;$global:LASTEXITCODE=1
                '错误：DEVICE_UI_BLOCKED: secure keyguard blocks Wi-Fi settings'
            }
            $caught=''
            try {Invoke-NetworkPreflight -Context 'mock'} catch {$caught=$_.Exception.Message}
            if ($script:mockCalls -ne 1 -or -not $script:deviceBlocked) {throw 'blocked network preflight retried or action state missing'}
            if ($caught -notmatch 'DEVICE_UI_BLOCKED' -or -not $script:deviceError.requires_user_action) {throw 'network block action detail lost'}
        """, worker_functions=("Invoke-NetworkPreflight", "Get-CollectorFailureSummary", "Assert-NoDeviceUiBlock"))

    def test_network_preflight_connection_loss_is_actionable_and_not_retried(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog {param([string]$Message)}
            function Start-Sleep {param([int]$Seconds) throw 'connection loss must not sleep/retry'}
            $collectionConfig=[pscustomobject]@{device_serial='65HIU4NNTC7T8D59'}
            $collectorDirectory=(Get-Location).Path;$maxRecoveryAttempts=3
            $script:mockCalls=0;$script:deviceBlocked=$false;$script:deviceError=$null
            function python {
                $script:mockCalls++;$global:LASTEXITCODE=1
                '错误：GADC 固定设备 65HIU4NNTC7T8D59 当前不是 device 状态：未连接'
            }
            $caught=''
            try {Invoke-NetworkPreflight -Context 'mock'} catch {$caught=$_.Exception.Message}
            if ($script:mockCalls -ne 1 -or -not $script:deviceBlocked) {throw 'connection loss retried or action state missing'}
            if ($caught -notmatch 'DEVICE_CONNECTION_LOST') {throw 'connection loss marker missing'}
            if ($script:deviceError.type -ne 'DEVICE_CONNECTION_LOST' -or -not $script:deviceError.requires_user_action) {throw 'connection loss action detail lost'}
        """, worker_functions=("Invoke-NetworkPreflight", "Get-CollectorFailureSummary", "Assert-NoDeviceUiBlock"))

    def test_collector_connection_loss_does_not_restart_getapps(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog {param([string]$Message)}
            function Invoke-CollectionRecovery {throw 'connection loss must not restart GetApps'}
            $SettlementOnly=$false; $SkipNotification=$true; $maxRecoveryAttempts=3
            $collectionConfig=[pscustomobject]@{device_serial='MOCK'}
            $collectorDirectory=(Get-Location).Path; $collectorArguments=@('run')
            $script:deviceBlocked=$false; $script:deviceError=$null; $script:mockCalls=0
            function python {
                $script:mockCalls++; $global:LASTEXITCODE=1
                '错误：ADB_DEVICE_CONNECTION_ERROR: device offline; 页面找不到控件'
            }
            $caught=''
            try {Invoke-CollectorRun -Context 'mock'} catch {$caught=$_.Exception.Message}
            if ($script:mockCalls -ne 1 -or -not $script:deviceBlocked) {throw 'connection loss retried or state missing'}
            if ($caught -notmatch 'DEVICE_CONNECTION_LOST' -or $caught -match '人工解锁') {throw 'connection loss mislabeled as keyguard'}
            if ($script:deviceError.type -ne 'DEVICE_CONNECTION_LOST' -or -not $script:deviceError.requires_user_action) {throw 'connection action detail missing'}
            if (Test-RepairableCollectorFailure -Lines @('ADB_DEVICE_CONNECTION_ERROR 页面找不到控件')) {throw 'connection loss is repairable'}
        """, worker_functions=("Invoke-CollectorRun", "Get-CollectorFailureSummary", "Test-RepairableCollectorFailure", "Assert-NoDeviceUiBlock"))

    def test_known_missing_is_not_pending_but_other_missing_dates_are(self):
        self.run_powershell(r"""
            $s=[pscustomobject]@{status='known_missing';data_complete=$false;known_missing=$true;settlement_state='acknowledged'}
            if (Test-PendingSettlementStatus -Status $s -StatusDate '20261013') { throw 'known missing reopened' }
            $s.status='historical_missing';$s.known_missing=$false;$s.settlement_state=''
            if (-not (Test-PendingSettlementStatus -Status $s -StatusDate '20261012')) { throw 'unknown missing day auto-exempted' }
        """, daily_functions=("Get-StatusPropertyValue", "Test-StatusProperty", "Test-PendingSettlementStatus"))

    def test_known_missing_yesterday_is_not_added_to_settlement_queue(self):
        self.run_powershell(r"""
            $privateDirectory=Join-Path ([System.IO.Path]::GetTempPath()) ('gadc-queue-'+[guid]::NewGuid().ToString('N'))
            $statusDir=Join-Path $privateDirectory 'status'
            [System.IO.Directory]::CreateDirectory($statusDir) | Out-Null
            try {
                $knownPath=Join-Path $statusDir '20261013.json'
                '{"status":"known_missing","known_missing":true,"settlement_state":"acknowledged","data_complete":false}' |
                    Set-Content -LiteralPath $knownPath -Encoding utf8
                '{"status":"historical_missing","data_complete":false}' |
                    Set-Content -LiteralPath (Join-Path $statusDir '20261012.json') -Encoding utf8
                $queue=@(Get-SettlementQueue -Today '20261014' -PreviousDate '20261013')
                if (($queue -join ',') -ne '20261012') {throw ('acknowledged yesterday queued: '+($queue -join ','))}
                '{"status":"failed","data_complete":false}' | Set-Content -LiteralPath $knownPath -Encoding utf8
                $queue=@(Get-SettlementQueue -Today '20261014' -PreviousDate '20261013')
                if (($queue -join ',') -ne '20261013,20261012') {throw 'unacknowledged yesterday must remain first'}
            }
            finally {Remove-Item -LiteralPath $privateDirectory -Recurse -Force}
        """, daily_functions=("Get-StatusPropertyValue", "Test-StatusProperty", "Test-PendingSettlementStatus",
                               "Get-PendingSettlementDates", "Get-SettlementQueue"))

    def test_central_known_missing_policy_filters_legacy_and_previous_dates(self):
        script = r"""
            $knownDates=@(Get-KnownMissingDates -PolicyDirectory '__POLICY_DIRECTORY__')
            if ($knownDates -notcontains '20260919' -or $knownDates -notcontains '20261013' -or $knownDates -notcontains '20261024' -or $knownDates -notcontains '20261031' -or $knownDates -notcontains '20261101' -or $knownDates -contains '20261012') {
                throw 'central policy date set incorrect'
            }
            $privateDirectory=Join-Path ([System.IO.Path]::GetTempPath()) ('gadc-central-queue-'+[guid]::NewGuid().ToString('N'))
            $statusDir=Join-Path $privateDirectory 'status'
            [System.IO.Directory]::CreateDirectory($statusDir) | Out-Null
            try {
                foreach ($dateText in @('20260919','20261012','20261013')) {
                    '{"status":"historical_missing","data_complete":false}' |
                        Set-Content -LiteralPath (Join-Path $statusDir ($dateText+'.json')) -Encoding utf8
                }
                $pending=@(Get-PendingSettlementDates -Today '20261014' -KnownMissingDates $knownDates)
                if (($pending -join ',') -ne '20261012') {throw 'legacy central-policy date reopened'}
                $queue=@(Get-SettlementQueue -Today '20261014' -PreviousDate '20261013' -KnownMissingDates $knownDates)
                if (($queue -join ',') -ne '20261012') {throw 'central-policy yesterday forced into queue'}
                Remove-Item -LiteralPath (Join-Path $statusDir '20261013.json')
                $queue=@(Get-SettlementQueue -Today '20261014' -PreviousDate '20261013' -KnownMissingDates $knownDates)
                if (($queue -join ',') -ne '20261012') {throw 'central-policy yesterday without status forced into queue'}
            }
            finally {Remove-Item -LiteralPath $privateDirectory -Recurse -Force}
        """.replace("__POLICY_DIRECTORY__", str(ROOT).replace("'", "''"))
        self.run_powershell(script, daily_functions=("Get-StatusPropertyValue", "Test-StatusProperty", "Test-PendingSettlementStatus",
                                                   "Get-KnownMissingDates", "Get-PendingSettlementDates", "Get-SettlementQueue"))

    def test_device_blocked_handler_persists_action_state_and_fails_run(self):
        self.run_powershell(r"""
            $handler=$workerAst.Find({param($node)
                $node -is [System.Management.Automation.Language.CatchClauseAst] -and $node.Extent.Text -match 'PUBLISH_PENDING:'
            },$true)
            $text=$handler.Body.Extent.Text
            $body=$text.Substring(1,$text.Length-2)
            function Write-RunLog {param([string]$Message)}
            function Set-PlanState {param([string]$Status,[string]$Detail)}
            function Send-OutcomeNotification {param([string]$Title,[string]$Message,[int]$Priority,[string]$Tags,[string]$LogLabel)}
            function Write-RunStatus {param([string]$Status,[string]$Detail)
                $script:savedStatus=$Status;$script:savedRequiresAction=$deviceBlocked
            }
            $runExpired=$false;$deviceBlocked=$true;$activePlan=$false;$planRunId='mock';$sheetName='mock'
            try {throw 'DEVICE_UI_BLOCKED secure keyguard'} catch {Invoke-Expression $body}
            if ($script:savedStatus -ne 'blocked_device' -or -not $script:savedRequiresAction -or $scriptExitCode -ne 1) {
                throw 'blocked device failure status incorrect'
            }
        """)

    def test_current_day_gate_expires_a_collection_on_day_change(self):
        self.run_powershell(r"""
            function Get-Date {param([string]$Format) '20261015'}
            $enforceCurrentDay=$true;$runDate='20261014';$script:runExpired=$false
            $caught=''
            try {Assert-RunDateCurrent} catch {$caught=$_.Exception.Message}
            if (-not $script:runExpired -or -not $caught) {throw 'collection crossed day boundary'}
            $enforceCurrentDay=$false;$script:runExpired=$false
            Assert-RunDateCurrent
            if ($script:runExpired) {throw 'existing historical CSV cannot sync across dates'}
        """, worker_functions=("Assert-RunDateCurrent",))

    def test_authentication_and_permission_stop_retry_and_preserve_details(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            function Start-Sleep { param([int]$Seconds) throw 'authorization must not retry' }
            $collectorDirectory = 'mock'; $sheetName = 'mock'; $spreadsheetToken = 'mock'
            $weeklySpreadsheetUrl = 'mock'; $runDate = '20261009'
            foreach ($kind in @('authentication', 'permission')) {
                $script:mockKind = $kind
                $script:mockCalls = 0
                function python {
                    $script:mockCalls++
                    $global:LASTEXITCODE = 1
                    'GADC_SYNC_ERROR ' + (@{identity='user';error=@{
                        type=$script:mockKind;subtype='token_missing';message='authorization required';hint='please re-authorize'
                        permission_violations=@(@{subject='user';missing_scopes=@('sheets:spreadsheet:read')})
                    }} | ConvertTo-Json -Depth 6 -Compress)
                }
                $caught = $null
                try { Invoke-FeishuSync -CsvFullPath 'mock.csv' -Context 'mock' }
                catch { $caught = $_.Exception.Message }
                if ($script:mockCalls -ne 1) { throw 'authorization was retried' }
                if ($caught -notmatch 'type=' + $kind -or $caught -notmatch 'token_missing' -or
                    $caught -notmatch 'authorization required' -or $caught -notmatch 'please re-authorize') {
                    throw "missing authorization details: $caught"
                }
                if (-not $script:syncError.requires_user_action -or $script:syncError.identity -ne 'user') { throw 'missing structured action state' }
                if ($script:syncError.permission_violations.Count -ne 1) { throw 'missing permission violations' }
            }
        """, worker_functions=("Get-ObjectPropertyValue", "Get-FeishuSyncError", "Format-FeishuSyncError", "Invoke-FeishuSync"))

    def test_legacy_multiline_authentication_error_is_recognized(self):
        self.run_powershell(r"""
            $lines = @('错误：{','  "ok": false,','  "identity": "user",','  "error": {',
                '    "type": "authentication",','    "subtype": "token_missing",',
                '    "message": "need authorization",','    "hint": "re-authorize"','  }','}')
            $result = Get-FeishuSyncError -Lines $lines -FallbackMessage 'exit 1'
            if ($result.type -ne 'authentication' -or $result.hint -ne 're-authorize' -or -not $result.requires_user_action) { throw 'legacy auth error lost' }
        """, worker_functions=("Get-ObjectPropertyValue", "Get-FeishuSyncError"))

    def test_transient_error_retains_three_attempts_and_backoff(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            $script:mockWaits = [System.Collections.Generic.List[int]]::new()
            function Start-Sleep { param([int]$Seconds) $script:mockWaits.Add($Seconds) }
            $collectorDirectory = 'mock'; $sheetName = 'mock'; $spreadsheetToken = 'mock'
            $weeklySpreadsheetUrl = 'mock'; $runDate = '20261009'; $script:mockCalls = 0
            function python {
                $script:mockCalls++
                $global:LASTEXITCODE = 1
                'GADC_SYNC_ERROR {"error":{"type":"timeout","message":"temporary timeout"}}'
            }
            $caught = $null
            try { Invoke-FeishuSync -CsvFullPath 'mock.csv' -Context 'mock' }
            catch { $caught = $_.Exception.Message }
            if ($script:mockCalls -ne 3 -or ($script:mockWaits -join ',') -ne '10,20') { throw 'transient retry changed' }
            if ($caught -notmatch 'temporary timeout' -or $script:syncError.requires_user_action) { throw 'transient details wrong' }
        """, worker_functions=("Get-ObjectPropertyValue", "Get-FeishuSyncError", "Format-FeishuSyncError", "Invoke-FeishuSync"))

    def test_weekly_auth_failure_retains_daily_commit_then_retry_clears_error(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            function Start-Sleep { param([int]$Seconds) throw 'authorization must not retry' }
            $collectorDirectory = 'mock'; $sheetName = 'mock'; $spreadsheetToken = 'mock'
            $weeklySpreadsheetUrl = 'mock'; $runDate = '20261009'; $script:mockCalls = 0
            function python {
                $script:mockCalls++
                if ($script:mockCalls -eq 1) { $global:LASTEXITCODE = 0; '{"rows":20}'; return }
                $global:LASTEXITCODE = 1
                'GADC_SYNC_ERROR {"error":{"type":"authentication","subtype":"token_missing","message":"weekly authorization","hint":"login"}}'
            }
            try { Invoke-FeishuSync -CsvFullPath 'mock.csv' -Context 'mock' } catch {}
            if ($script:mockCalls -ne 2 -or -not $script:dailySyncCommitted -or -not $script:syncError.requires_user_action) { throw 'daily commit or weekly auth missing' }
            $script:mockCalls = 0
            function python {
                $script:mockCalls++
                $global:LASTEXITCODE = 0
                if ($script:mockCalls -eq 1) { '{"rows":20}' } else { '{"published":true,"rows":3}' }
            }
            $result = Invoke-FeishuSync -CsvFullPath 'mock.csv' -Context 'mock'
            if ($null -ne $script:syncError -or -not $script:weeklySyncCommitted -or $result.sync_attempts -ne 1) { throw 'success did not clear action state' }
        """, worker_functions=("Get-ObjectPropertyValue", "Get-FeishuSyncError", "Format-FeishuSyncError", "Invoke-FeishuSync"))

    def test_wrapper_requires_actual_publication_and_fresh_state(self):
        self.run_powershell(r"""
            $start = [DateTimeOffset]::Parse('2026-10-09T09:00:00+08:00')
            $s = [pscustomobject]@{run_date='20261009';updated_at='2026-10-09T10:00:00+08:00';run_id='rank-20261009-01-mock';
                status='completed';acceptance_state='complete';daily_status='completed';weekly_status='published';
                weekly_published=$true;retry_pending=$false;publish_deferred=$false;plan_status='completed'}
            function Decide { param([int]$ExitCode=0) Get-RunCompletionDecision -Status $s -WorkerExitCode $ExitCode -WorkerStartedAt $start -RunDate '20261009' }
            $d = Decide; if (-not $d.success -or $d.exit_code -ne 0) { throw 'valid completion rejected' }
            $s.status='publish_pending';$s.acceptance_state='accepted_with_gaps';$s.daily_status='sync_pending';$s.weekly_status='sync_pending'
            $s.weekly_published=$false;$s.retry_pending=$true;$s.publish_deferred=$true;$s.plan_status='syncing'
            foreach ($exitCode in @(0,1)) {
                $d = Decide $exitCode
                if ($d.success -or $d.exit_code -eq 0 -or $d.reason -ne 'publish_pending') { throw 'accepted gap publish failure became success' }
            }
            $s.status='completed_with_gaps';$s.daily_status='completed';$s.weekly_status='published';$s.weekly_published=$true
            $s.retry_pending=$false;$s.publish_deferred=$false;$s.plan_status='completed_with_gaps'
            $d = Decide; if (-not $d.success) { throw 'published accepted gaps rejected' }
            $s.plan_status='syncing'; $d=Decide; if ($d.success -or $d.exit_code -eq 0) { throw 'open plan became success' }
            $s.plan_status='completed_with_gaps';$s.updated_at='2026-10-09T08:00:00+08:00'
            $d=Decide; if ($d.success -or $d.reason -ne 'missing_or_stale_status') { throw 'stale success reused' }
            $d = Get-RunCompletionDecision -Status $null -WorkerExitCode 0 -WorkerStartedAt $start -RunDate '20261009'
            if ($d.success -or $d.exit_code -eq 0) { throw 'missing status became success' }
        """, daily_functions=("Get-StatusPropertyValue", "Test-StatusProperty", "Get-RunCompletionDecision"))

    def test_failure_handlers_save_delivered_failed_and_skipped_notifications(self):
        self.run_powershell(r"""
            $handler = $workerAst.Find({ param($node)
                $node -is [System.Management.Automation.Language.CatchClauseAst] -and $node.Extent.Text -match 'PUBLISH_PENDING:'
            }, $true)
            if ($null -eq $handler) { throw 'failure handler missing' }
            $handlerText = $handler.Body.Extent.Text
            $handlerBody = $handlerText.Substring(1, $handlerText.Length - 2)
            function Write-RunLog { param([string]$Message) }
            function Set-PlanState { param([string]$Status,[string]$Detail) }
            function Write-RunStatus { param([string]$Status,[string]$Detail)
                $script:savedStatus=$Status; $script:savedNotification=$script:notificationStatus
            }
            function Send-NtfyNotification {
                $script:mockCalls++
                if ($script:failNotification) { throw 'notification transport failed' }
            }
            $runExpired=$false; $activePlan=$false; $planRunId='mock';$sheetName='mock'
            $deviceBlocked=$false
            $dailySyncCommitted=$false;$weeklySyncCommitted=$false;$acceptedWithGaps=$false
            foreach ($publishable in @($true,$false)) {
                foreach ($mode in @('delivered','failed','skipped')) {
                    $collectionPublishable=$publishable;$sourceCsvPath='mock.csv'
                    $SkipNotification=$mode -eq 'skipped';$script:failNotification=$mode -eq 'failed'
                    $script:notificationStatus='pending';$script:mockCalls=0
                    try { throw 'mock sync failed' } catch { Invoke-Expression $handlerBody }
                    $expectedStatus=if($publishable){'publish_pending'}else{'failed'}
                    if ($script:savedStatus -ne $expectedStatus -or $script:savedNotification -ne $mode) { throw 'notification state persisted too early' }
                    if ($scriptExitCode -ne 1) { throw 'failure became exit 0' }
                    if ($mode -eq 'skipped' -and $script:mockCalls -ne 0) { throw 'skip sent notification' }
                }
            }
        """, worker_functions=("Send-OutcomeNotification",))


    def test_started_batch_id_survives_failure_before_result_without_completion(self):
        self.run_powershell(r"""
            function Assert-RunDateCurrent {}
            function Write-RunLog { param([string]$Message) }
            function Invoke-CollectionRecovery { throw 'blocked device must not restart GetApps' }
            $SettlementOnly=$false; $SkipNotification=$true; $maxRecoveryAttempts=3
            $collectionConfig=[pscustomobject]@{device_serial=''}
            $collectorDirectory=(Get-Location).Path; $collectorArguments=@('run')
            $script:planRunId=''; $script:deviceBlocked=$false; $script:deviceError=$null
            $script:collectionComplete=$false; $script:collectionPublishable=$false
            $script:resultReturned=$false
            function python {
                $global:LASTEXITCODE=1
                'GADC_RUN_STARTED {"run_id":"rank-20261022-01-mock","sheet_name":"20261022"}'
                '错误：DEVICE_UI_BLOCKED: mock device preflight blocked'
            }
            $caught=''
            try { $result=Invoke-CollectorRun -Context 'mock'; $script:resultReturned=$true }
            catch { $caught=$_.Exception.Message }
            if ($planRunId -ne 'rank-20261022-01-mock') { throw 'selected batch identity lost before result' }
            if ($caught -notmatch 'DEVICE_UI_BLOCKED' -or -not $script:deviceBlocked) { throw 'failure handling bypassed' }
            if ($script:resultReturned -or $collectionComplete -or $collectionPublishable) { throw 'started event became successful result' }
        """, worker_functions=("Invoke-CollectorRun", "Get-CollectorFailureSummary", "Test-RepairableCollectorFailure", "Assert-NoDeviceUiBlock"))


if __name__ == "__main__":
    unittest.main()
