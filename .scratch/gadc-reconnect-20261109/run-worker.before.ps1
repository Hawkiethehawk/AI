[CmdletBinding()]
param(
    [switch]$SyncExistingCsv,
    [switch]$RepairExisting,
    [switch]$SettlementOnly,
    [string]$ResumeRunId = '',
    [ValidatePattern('^$|^\d{8}$')]
    [string]$RunDate = '',
    [string]$CsvPath = '',
    [switch]$SkipNotification
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$workspace = 'F:\ADB'
$collectorDirectory = Join-Path $workspace 'gadc'
$privateDirectory = Join-Path $workspace '.private\gadc'
$appbrainKeyPath = Join-Path $workspace '.private\appbrain\api-key.txt'
$appbrainCachePath = Join-Path $privateDirectory 'cache\appbrain-launch.json'
$logDirectory = Join-Path $privateDirectory 'logs'
$ntfyConfigPath = Join-Path $privateDirectory 'ntfy.json'
$privateConfigPath = Join-Path $privateDirectory 'config.json'
$spreadsheetToken = ''
$larkCliPath = 'C:\Users\cy\AppData\Roaming\npm\lark-cli.cmd'
$utf8 = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$env:PYTHONIOENCODING = 'utf-8'

if (-not (Test-Path -LiteralPath $larkCliPath -PathType Leaf)) {
    throw "lark-cli was not found at $larkCliPath"
}
$env:LARK_CLI = $larkCliPath

New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
$startedAt = Get-Date
$runDate = if ([string]::IsNullOrWhiteSpace($RunDate)) { $startedAt.ToString('yyyyMMdd') } else { $RunDate }
if (-not $SettlementOnly -and -not $SyncExistingCsv -and $runDate -ne $startedAt.ToString('yyyyMMdd')) {
    throw "实时采集只能使用当天日期；$runDate 只能通过 -SettlementOnly 或 -SyncExistingCsv 处理已有历史数据，禁止补采旧日榜单。"
}
$sheetName = $runDate
$collectionConfig = Get-Content -Raw -LiteralPath (Join-Path $collectorDirectory 'config.json') | ConvertFrom-Json
$privateConfig = Get-Content -Raw -LiteralPath $privateConfigPath | ConvertFrom-Json
$spreadsheetTokenProperty = $privateConfig.PSObject.Properties['spreadsheet_token']
if ($spreadsheetTokenProperty) {
    $spreadsheetToken = [string]$spreadsheetTokenProperty.Value
}
if ([string]::IsNullOrWhiteSpace($spreadsheetToken)) {
    throw "私有配置缺少 spreadsheet_token：$privateConfigPath"
}
$wifiPasswordProperty = $privateConfig.PSObject.Properties['wifi_password']
$wifiPasswordEnvProperty = $collectionConfig.PSObject.Properties['wifi_password_env']
$wifiPasswordEnvName = if ($wifiPasswordEnvProperty) { [string]$wifiPasswordEnvProperty.Value } else { 'GADC_WIFI_PASSWORD' }
if ($wifiPasswordProperty -and -not [string]::IsNullOrWhiteSpace($wifiPasswordEnvName)) {
    Set-Item -Path ("Env:{0}" -f $wifiPasswordEnvName) -Value ([string]$wifiPasswordProperty.Value)
}
$weeklySpreadsheetUrl = ''
$weeklySpreadsheetProperty = $collectionConfig.PSObject.Properties['weekly_spreadsheet_url']
if ($weeklySpreadsheetProperty) {
    $weeklySpreadsheetUrl = [string]$weeklySpreadsheetProperty.Value
}
$settlementStatusPath = Join-Path (Join-Path $privateDirectory 'status') ("{0}.json" -f $runDate)
if ($SettlementOnly -and $SyncExistingCsv) {
    throw '前日结算模式不能同时使用 -SyncExistingCsv。'
}
if ($SettlementOnly -and [string]::IsNullOrWhiteSpace($RunDate)) {
    throw '前日结算模式必须显式提供 -RunDate。'
}
$pendingPlanPath = Join-Path $privateDirectory 'pending-plan.json'
$defaultPlanPath = Join-Path $collectorDirectory 'plans\daily-default.json'
$planPath = $defaultPlanPath
$planIsPending = $false
$collectorArguments = @('run', '--config', '.\config.json', '--skip-network-preflight')
$effectiveSyncExistingCsv = [bool]$SyncExistingCsv
$settlementNoOp = $false
$settlementSourceCsv = ''
$settlementStatus = $null
$settlementAcknowledged = $false
$activePlan = $false
$planRunId = ''
$planGroupCount = 0
$syncOnlyCsv = $null
$regionCount = @($collectionConfig.regions).Count
$categoryCount = @($collectionConfig.categories).Count
$topN = if ($collectionConfig.top_n) { [int]$collectionConfig.top_n } else { 20 }
$networkRetryConfig = $collectionConfig.PSObject.Properties['network_retry']
$networkRetryMaxAttempts = 5
$networkRetryIntervalSeconds = 3600
if ($networkRetryConfig -and $null -ne $networkRetryConfig.Value) {
    $configuredMaxAttempts = $networkRetryConfig.Value.PSObject.Properties['max_attempts']
    $configuredInterval = $networkRetryConfig.Value.PSObject.Properties['interval_seconds']
    if ($configuredMaxAttempts) {
        $networkRetryMaxAttempts = [int]$configuredMaxAttempts.Value
    }
    if ($configuredInterval) {
        $networkRetryIntervalSeconds = [int]$configuredInterval.Value
    }
}
if (-not $SettlementOnly -and ($networkRetryMaxAttempts -lt 1 -or $networkRetryMaxAttempts -gt 12)) {
    throw 'network_retry.max_attempts 必须在 1 到 12 之间。'
}
if (-not $SettlementOnly -and ($networkRetryIntervalSeconds -lt 60 -or $networkRetryIntervalSeconds -gt 86400)) {
    throw 'network_retry.interval_seconds 必须在 60 到 86400 之间。'
}
if ($SettlementOnly) {
    # Historical settlement reads existing data only. It never retries a
    # device collection or carries an hourly loop across dates.
    $networkRetryMaxAttempts = 0
}
if ($collectionConfig.feishu_sheet_name) {
    $sheetName = [string]$collectionConfig.feishu_sheet_name
}
if ($SettlementOnly) {
    # Historical settlement must never consume the global current-day queue.
    $planPath = $defaultPlanPath
    if (Test-Path -LiteralPath $settlementStatusPath -PathType Leaf) {
        try {
            $settlementStatus = Get-Content -Raw -LiteralPath $settlementStatusPath | ConvertFrom-Json
            $acknowledgedProperty = $settlementStatus.PSObject.Properties['settlement_state']
            $knownMissingProperty = $settlementStatus.PSObject.Properties['known_missing']
            $settlementAcknowledged =
                ($acknowledgedProperty -and [string]$acknowledgedProperty.Value -eq 'acknowledged') -or
                ($knownMissingProperty -and [bool]$knownMissingProperty.Value)
            $runIdProperty = $settlementStatus.PSObject.Properties['run_id']
            if ([string]::IsNullOrWhiteSpace($ResumeRunId) -and $runIdProperty -and -not [string]::IsNullOrWhiteSpace([string]$runIdProperty.Value)) {
                $candidateRunId = [string]$runIdProperty.Value
                if ($candidateRunId -like ("rank-{0}-*" -f $runDate)) {
                    $ResumeRunId = $candidateRunId
                }
                else {
                    Write-Host "忽略日期不一致的前日运行 ID：$candidateRunId；目标日期为 $runDate。"
                }
            }
            $settlementStatusProperty = $settlementStatus.PSObject.Properties['status']
            $settlementStatusValue = if ($settlementStatusProperty) { [string]$settlementStatusProperty.Value } else { '' }
            $settlementDataCompleteProperty = $settlementStatus.PSObject.Properties['data_complete']
            $settlementDataComplete = $settlementDataCompleteProperty -and [bool]$settlementDataCompleteProperty.Value
            $candidateCsvProperty = $settlementStatus.PSObject.Properties['source_csv']
            $candidateCsv = if ($candidateCsvProperty) { [string]$candidateCsvProperty.Value } else { '' }
            $sourceCsvCanBeReused = $settlementStatusValue -eq 'publish_pending' -or $settlementDataComplete
            $sourceCsvRunMatches = $false
            if (-not [string]::IsNullOrWhiteSpace($ResumeRunId)) {
                $runSeparator = $ResumeRunId.LastIndexOf('-')
                if ($runSeparator -gt 0) {
                    $expectedSourceCsv = "{0}.csv" -f $ResumeRunId.Substring(0, $runSeparator)
                    $sourceCsvRunMatches = [System.IO.Path]::GetFileName($candidateCsv) -ieq $expectedSourceCsv
                }
            }
            if ($sourceCsvCanBeReused -and $sourceCsvRunMatches -and -not [string]::IsNullOrWhiteSpace($candidateCsv) -and
                (Test-Path -LiteralPath $candidateCsv -PathType Leaf) -and
                ([System.IO.Path]::GetFileName($candidateCsv) -like ("rank-{0}-*.csv" -f $runDate))) {
                $settlementSourceCsv = (Get-Item -LiteralPath $candidateCsv).FullName
                $effectiveSyncExistingCsv = $true
                $CsvPath = $settlementSourceCsv
            }
        }
        catch {
            # The plan lookup below remains the fallback when the status file
            # is damaged or only partially written.
        }
    }
}
$activePlan = -not $effectiveSyncExistingCsv -and -not $SettlementOnly
$executionMode = if ($SettlementOnly) {
    if ($settlementSourceCsv) { 'previous_day_settlement_csv' } else { 'previous_day_settlement' }
}
elseif ($effectiveSyncExistingCsv) {
    'sync_existing_csv'
}
else {
    'collect_and_sync'
}
if (-not $effectiveSyncExistingCsv -and -not $SettlementOnly -and (Test-Path -LiteralPath $pendingPlanPath -PathType Leaf)) {
    $planPath = $pendingPlanPath
    $planIsPending = $true
}
if (-not $effectiveSyncExistingCsv -and -not $settlementAcknowledged -and -not (Test-Path -LiteralPath $planPath -PathType Leaf)) {
    throw "GADC 计划不存在：$planPath"
}
if ($settlementAcknowledged) {
    # Preserve an explicitly acknowledged missing day; do not overwrite it
    # with a running, completed, or missing status during later settlement.
    $settlementNoOp = $true
}
elseif ($effectiveSyncExistingCsv) {
    if ([string]::IsNullOrWhiteSpace($CsvPath)) {
        throw '仅同步已有 CSV 时必须显式提供 -CsvPath。'
    }
    $syncOnlyCsv = Get-Item -LiteralPath $CsvPath -ErrorAction Stop
    if ($syncOnlyCsv.PSIsContainer -or $syncOnlyCsv.Extension -ine '.csv') {
        throw "仅同步已有 CSV 时路径必须是 CSV 文件：$CsvPath"
    }
}
elseif ($RepairExisting) {
    throw '仅修复已有日期页时必须同时提供 -SyncExistingCsv。'
}
else {
Push-Location $collectorDirectory
try {
    if ($SettlementOnly -and [string]::IsNullOrWhiteSpace($ResumeRunId)) {
        $latestPlanOutput = & python .\collector.py plan latest --plan $planPath --run-date $runDate 2>&1
        if ($LASTEXITCODE -eq 0) {
            try {
                $latestPlan = ($latestPlanOutput | Select-Object -Last 1 | ConvertFrom-Json)
                if ($latestPlan.found -and $latestPlan.run_id) {
                    $ResumeRunId = [string]$latestPlan.run_id
                }
            }
            catch {
                Write-Host "无法解析前日最新计划，保留历史待处理状态：$($_.Exception.Message)"
            }
        }
    }
    $planDescriptionArguments = @('plan', 'describe', '--plan', $planPath, '--run-date', $runDate)
    if (-not [string]::IsNullOrWhiteSpace($ResumeRunId)) {
        $planDescriptionArguments += @('--run-id', $ResumeRunId)
    }
    $planDescription = & python .\collector.py @planDescriptionArguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "无法读取 GADC 计划：$($planDescription -join '; ')"
    }
    $plan = ($planDescription | Select-Object -Last 1 | ConvertFrom-Json)
}
finally {
    Pop-Location
}
$sheetName = [string]$plan.sheet_name
$planRunId = [string]$plan.run_id
if ($SettlementOnly -and -not [string]::IsNullOrWhiteSpace($planRunId)) {
    # A CSV may exist even when a run failed before writing source_csv to
    # status. Its contents must still pass the DB/evidence checks below.
    $lastSeparator = $planRunId.LastIndexOf('-')
    if ($lastSeparator -gt 0 -and $planRunId -like ("rank-{0}-*" -f $runDate)) {
        $candidateCsv = Join-Path $collectorDirectory ("data\{0}.csv" -f $planRunId.Substring(0, $lastSeparator))
        if (Test-Path -LiteralPath $candidateCsv -PathType Leaf) {
            $settlementSourceCsv = (Get-Item -LiteralPath $candidateCsv).FullName
            $CsvPath = $settlementSourceCsv
            $syncOnlyCsv = Get-Item -LiteralPath $settlementSourceCsv
            $ResumeRunId = $planRunId
            $effectiveSyncExistingCsv = $true
            $executionMode = 'previous_day_settlement_csv'
        }
    }
}
$planGroupCount = [int]$plan.group_count
$regionCount = [int]$plan.country_count
$categoryCount = [int]$plan.category_count
$collectorArguments += @('--plan', $planPath, '--run-date', $runDate)
if (-not [string]::IsNullOrWhiteSpace($ResumeRunId)) {
    $collectorArguments += @('--resume-run-id', $ResumeRunId)
}
}
$logPath = Join-Path $logDirectory ("{0}.log" -f $runDate)
$statusDirectory = Join-Path $privateDirectory 'status'
$statusPath = Join-Path $statusDirectory ("{0}.json" -f $runDate)
$attemptLedgerPath = Join-Path $statusDirectory ("{0}.attempts.jsonl" -f $runDate)
$attemptId = [guid]::NewGuid().ToString('N')
$completedGroupCount = 0
$runResult = $null
$maxRecoveryAttempts = 3
$networkRetryAttempts = 0
$networkRetryResolved = $false
$dailyStatus = 'pending'
$dailyRows = 0
$dailyRedRows = $null
$dailyColorCountsStatus = 'unverified'
$dailyColorAudit = $null
$weeklyColorAudit = $null
$weeklyStatus = 'pending'
$weeklyPublished = $false
$weeklyRows = 0
$weeklyRedRows = 0
$weeklyYellowRows = 0
$weeklyColorCountsStatus = 'pre_validation'
$historyComplete = $null
$historyMissingDates = @()
$historyWarningSheets = @()
$skippedRegions = @()
$notificationStatus = 'pending'
$sourceCsvPath = ''
$collectionComplete = $false
$collectionPublishable = $false
$acceptedWithGaps = $false
$gapGroups = @()
$rejectedGroups = @()
$consistencySuspiciousGroups = @()
$acceptanceState = 'pending'
$publishDeferred = $false
$planState = ''
$dailySyncCommitted = $false
$weeklySyncCommitted = $false
$syncError = $null
$deviceBlocked = $false
$deviceError = $null
$summary = $null
$weeklySummary = $null
$redLaunchValidation = [pscustomobject]@{
    status = 'pending'
    error = ''
    incomplete_marker = $null
}
$skippedRegionText = ''
$runExpired = $false
$scriptExitCode = 0
$workerMutex = $null
$workerMutexAcquired = $false
$enforceCurrentDay = (-not $effectiveSyncExistingCsv -and -not $SettlementOnly)

function Write-RunLog {
    param([string]$Message)
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    $line | Tee-Object -FilePath $logPath -Append | Out-Null
}

function Write-AttemptEvent {
    param(
        [Parameter(Mandatory = $true)][string]$Phase,
        [Parameter(Mandatory = $true)][string]$Status,
        [string]$Detail = ''
    )
    try {
        New-Item -ItemType Directory -Force -Path $statusDirectory | Out-Null
        $payload = [ordered]@{
            schema_version = 1
            run_date = $runDate
            attempt_id = $attemptId
            execution_mode = $executionMode
            phase = $Phase
            status = $Status
            run_id = $planRunId
            daily_status = $dailyStatus
            daily_rows = $dailyRows
            daily_red_rows = $dailyRedRows
            daily_color_counts_status = $dailyColorCountsStatus
            daily_color_audit = $dailyColorAudit
            weekly_color_audit = $weeklyColorAudit
            weekly_status = $weeklyStatus
            weekly_published = [bool]$weeklyPublished
            weekly_rows = $weeklyRows
            weekly_color_counts_status = $weeklyColorCountsStatus
            red_launch_validation = $redLaunchValidation
            skipped_regions = @($skippedRegions)
            data_complete = [bool]$collectionComplete
            publishable = [bool]$collectionPublishable
            acceptance_state = $acceptanceState
            accepted_with_gaps = [bool]$acceptedWithGaps
            gap_groups = @($gapGroups)
            missing_categories = @($gapGroups)
            rejected_groups = @($rejectedGroups)
            publish_deferred = [bool]$publishDeferred
            retry_pending = ((@($skippedRegions).Count -gt 0 -and -not $acceptedWithGaps) -or $publishDeferred)
            network_retry_attempts = $networkRetryAttempts
            network_retry_max_attempts = $networkRetryMaxAttempts
            plan_status = $planState
            source_csv = $sourceCsvPath
            sync_error = $syncError
            blocked_device = [bool]$deviceBlocked
            device_error = $deviceError
            requires_user_action = ($deviceBlocked -or ($null -ne $syncError -and [bool]$syncError.requires_user_action))
            detail = $Detail
            updated_at = (Get-Date).ToString('o')
        }
        [System.IO.File]::AppendAllText(
            $attemptLedgerPath,
            (($payload | ConvertTo-Json -Depth 8 -Compress) + [Environment]::NewLine),
            $utf8
        )
    }
    catch {
        Write-RunLog "执行尝试记录写入失败（不影响主流程）：$($_.Exception.Message)"
    }
}

function Write-RunStatus {
    param(
        [Parameter(Mandatory = $true)][string]$Status,
        [string]$Detail = ''
    )
    New-Item -ItemType Directory -Force -Path $statusDirectory | Out-Null
    $payload = [ordered]@{
        schema_version = 1
        run_date = $runDate
        status = $Status
        run_id = $planRunId
        daily_status = $dailyStatus
        daily_rows = $dailyRows
        daily_red_rows = $dailyRedRows
        daily_color_counts_status = $dailyColorCountsStatus
        daily_color_audit = $dailyColorAudit
        weekly_color_audit = $weeklyColorAudit
        weekly_status = $weeklyStatus
        weekly_published = [bool]$weeklyPublished
        weekly_rows = $weeklyRows
        weekly_red_rows = $weeklyRedRows
        weekly_yellow_rows = $weeklyYellowRows
        weekly_color_counts_status = $weeklyColorCountsStatus
        red_launch_validation = $redLaunchValidation
        weekly_mode = 'available_only_current_run'
        execution_mode = $executionMode
        history_complete = $historyComplete
        history_missing_dates = @($historyMissingDates)
        history_warning_sheets = @($historyWarningSheets)
        skipped_regions = @($skippedRegions)
        data_complete = [bool]$collectionComplete
        publishable = [bool]$collectionPublishable
        acceptance_state = $acceptanceState
        accepted_with_gaps = [bool]$acceptedWithGaps
        gap_groups = @($gapGroups)
        missing_categories = @($gapGroups)
        rejected_groups = @($rejectedGroups)
        consistency_suspicious_groups = @($consistencySuspiciousGroups)
        publish_deferred = [bool]$publishDeferred
        retry_pending = ((@($skippedRegions).Count -gt 0 -and -not $acceptedWithGaps) -or $publishDeferred)
        network_retry_attempts = $networkRetryAttempts
        network_retry_max_attempts = $networkRetryMaxAttempts
        plan_status = $planState
        source_csv = $sourceCsvPath
        sync_error = $syncError
        blocked_device = [bool]$deviceBlocked
        device_error = $deviceError
        requires_user_action = ($deviceBlocked -or ($null -ne $syncError -and [bool]$syncError.requires_user_action))
        notification_status = $notificationStatus
        detail = $Detail
        updated_at = (Get-Date).ToString('o')
    }
    $temporaryPath = Join-Path $statusDirectory (".{0}.{1}.tmp" -f $runDate, [guid]::NewGuid().ToString('N'))
    try {
        $payload | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $temporaryPath -Encoding utf8
        [System.IO.File]::Move($temporaryPath, $statusPath, $true)
    }
    finally {
        Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
    }
    Write-AttemptEvent -Phase 'status' -Status $Status -Detail $Detail
}

function Assert-RunDateCurrent {
    if (-not $enforceCurrentDay) {
        return
    }
    $currentRunDate = Get-Date -Format 'yyyyMMdd'
    if ($currentRunDate -ne $runDate) {
        $script:runExpired = $true
        throw "采集任务 $runDate 已跨到新的一天（当前为 $currentRunDate），停止旧任务，不再续跑或同步。"
    }
}

function Get-ObjectPropertyValue {
    param(
        [AllowNull()][object]$Object,
        [Parameter(Mandatory = $true)][string]$Name
    )
    if ($null -eq $Object) {
        return $null
    }
    if ($Object -is [System.Collections.IDictionary] -and $Object.Contains($Name)) {
        return $Object[$Name]
    }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) {
        return $null
    }
    return $property.Value
}

function Assert-ExistingCsvCompleteness {
    param([Parameter(Mandatory = $true)][string]$CsvFullPath)

    if (-not $effectiveSyncExistingCsv) {
        return $null
    }
    if ([string]::IsNullOrWhiteSpace($ResumeRunId)) {
        throw '仅同步已有 CSV 默认拒绝未校验发布：必须同时提供与 CSV 对应的 -ResumeRunId。'
    }
    if ($ResumeRunId -notlike ("rank-{0}-*" -f $runDate)) {
        throw "已有 CSV 的运行 ID 与日期不一致：$ResumeRunId，期望 rank-$runDate-。"
    }
    $lastSeparator = $ResumeRunId.LastIndexOf('-')
    if ($lastSeparator -le 0) {
        throw "已有 CSV 的运行 ID 格式异常：$ResumeRunId。"
    }
    $expectedCsvLeaf = "{0}.csv" -f $ResumeRunId.Substring(0, $lastSeparator)
    $actualCsvLeaf = [System.IO.Path]::GetFileName($CsvFullPath)
    if ($actualCsvLeaf -ine $expectedCsvLeaf) {
        throw "已有 CSV 与运行 ID 不匹配：$actualCsvLeaf，期望 $expectedCsvLeaf。"
    }

    $completenessOutput = @()
    $completenessExitCode = 0
    Push-Location $collectorDirectory
    try {
        $completenessOutput = @(& python .\collector.py plan completeness --plan $defaultPlanPath --run-id $ResumeRunId 2>&1)
        $completenessExitCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($completenessExitCode -ne 0) {
        throw "无法校验已有 CSV 对应的采集完整性：$($completenessOutput -join '; ')"
    }
    $completenessText = @($completenessOutput | ForEach-Object { $_.ToString() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Last 1)
    if ($completenessText.Count -eq 0) {
        throw '已有 CSV 完整性校验没有返回结果。'
    }
    try {
        $completeness = $completenessText[0] | ConvertFrom-Json
    }
    catch {
        throw "已有 CSV 完整性校验结果无法解析：$($_.Exception.Message)"
    }
    if (-not $completeness.found) {
        throw "未找到已有 CSV 对应的采集运行：$ResumeRunId。"
    }
    if (-not $completeness.PSObject.Properties['publishable'] -or -not [bool]$completeness.publishable) {
        $missingGroups = if ($completeness.PSObject.Properties['missing_groups']) {
            $completeness.missing_groups | ConvertTo-Json -Compress -Depth 6
        }
        else {
            '未声明缺失组'
        }
        throw "已有 CSV 对应的采集不可安全发布，拒绝发布：$missingGroups"
    }

    $exportOutput = @()
    $exportExitCode = 0
    Push-Location $collectorDirectory
    try {
        $exportOutput = @(& python .\collector.py plan validate-export --plan $defaultPlanPath --run-id $ResumeRunId --csv $CsvFullPath 2>&1)
        $exportExitCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($exportExitCode -ne 0) {
        throw "已有 CSV 内容校验失败：$($exportOutput -join '; ')"
    }
    $exportText = @($exportOutput | ForEach-Object { $_.ToString() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Last 1)
    if ($exportText.Count -eq 0) {
        throw '已有 CSV 内容校验没有返回结果。'
    }
    try {
        $exportValidation = $exportText[0] | ConvertFrom-Json
    }
    catch {
        throw "已有 CSV 内容校验结果无法解析：$($_.Exception.Message)"
    }
    if (-not $exportValidation.found -or -not $exportValidation.valid) {
        throw "已有 CSV 内容校验未通过：$($exportText[0])"
    }
    $script:planRunId = $ResumeRunId
    $script:collectionComplete = [bool]$completeness.complete
    $script:collectionPublishable = [bool]$completeness.publishable
    $script:acceptedWithGaps = [bool]$completeness.accepted_with_gaps
    $script:gapGroups = @($completeness.gap_groups)
    $script:rejectedGroups = @($completeness.rejected_groups)
    $script:acceptanceState = if ($script:acceptedWithGaps) { 'accepted_with_gaps' } else { 'complete' }
    if ($completeness.PSObject.Properties['completed_groups']) {
        $script:completedGroupCount = [int]$completeness.completed_groups
    }
    Write-RunLog "已有 CSV 完整性与内容校验通过：$ResumeRunId，完成组数=$($completeness.completed_groups)，缺失组数=$(@($completeness.gap_groups).Count)，可发布=$($completeness.publishable)。"
    return $completeness
}

function Wait-ForNetworkRetry {
    param([Parameter(Mandatory = $true)][int]$Seconds)
    Assert-RunDateCurrent
    $nextDay = (Get-Date).Date.AddDays(1)
    $remaining = [int][Math]::Floor(($nextDay - (Get-Date)).TotalSeconds)
    if ($remaining -le 0) {
        Assert-RunDateCurrent
        return
    }
    $sleepSeconds = [int][Math]::Min($Seconds, $remaining)
    if ($sleepSeconds -gt 0) {
        Start-Sleep -Seconds $sleepSeconds
    }
    Assert-RunDateCurrent
}

function Assert-CsvDate {
    param(
        [Parameter(Mandatory = $true)][string]$CsvFullPath,
        [Parameter(Mandatory = $true)][string]$Context
    )
    $leaf = [System.IO.Path]::GetFileName($CsvFullPath)
    if ($leaf -notlike ("rank-{0}-*.csv" -f $runDate)) {
        throw "$Context 返回了错误日期 CSV：$leaf，期望前缀 rank-$runDate-。"
    }
    $script:sourceCsvPath = $CsvFullPath
}

function Assert-CollectorResultDate {
    param(
        [AllowNull()][object]$Result,
        [Parameter(Mandatory = $true)][string]$Context
    )
    Assert-RunDateCurrent
    if ($null -eq $Result) {
        throw "$Context 未返回采集结果。"
    }
    $resultSheetName = [string](Get-ObjectPropertyValue $Result 'sheet_name')
    if ($activePlan -and $resultSheetName -ne $sheetName) {
        throw "$Context 返回的日期页不一致：$resultSheetName，期望 $sheetName。"
    }
    $resultCsv = [string](Get-ObjectPropertyValue $Result 'csv')
    if ([string]::IsNullOrWhiteSpace($resultCsv)) {
        throw "$Context 未返回 CSV 路径。"
    }
    Assert-CsvDate -CsvFullPath $resultCsv -Context $Context
}

$workerMutex = [System.Threading.Mutex]::new($false, 'Local\GADC-Worker')
try {
    try {
        $workerMutexAcquired = $workerMutex.WaitOne(0)
    }
    catch [System.Threading.AbandonedMutexException] {
        $workerMutexAcquired = $true
    }
}
catch {
    $workerMutex.Dispose()
    throw
}
if (-not $workerMutexAcquired) {
    Write-RunLog "Worker entry skipped: another GADC collection or sync is already active."
    $workerMutex.Dispose()
    exit 2
}

function Get-NtfyToken {
    $config = Get-Content -Raw $ntfyConfigPath | ConvertFrom-Json
    $secure = ConvertTo-SecureString -String $config.token_protected
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

function Send-NtfyNotification {
    param(
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][string]$Message,
        [Parameter(Mandatory = $true)][int]$Priority,
        [Parameter(Mandatory = $true)][string]$Tags
    )
    $config = Get-Content -Raw $ntfyConfigPath | ConvertFrom-Json
    $token = Get-NtfyToken
    $headers = @{
        Authorization = "Bearer $token"
        Title = $Title
        Priority = "$Priority"
        Tags = $Tags
    }
    Invoke-RestMethod -Method Post -Uri $config.url -Headers $headers -ContentType 'text/plain; charset=utf-8' -Body $Message | Out-Null
}

function Send-OutcomeNotification {
    param(
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][string]$Message,
        [Parameter(Mandatory = $true)][int]$Priority,
        [Parameter(Mandatory = $true)][string]$Tags,
        [Parameter(Mandatory = $true)][string]$LogLabel
    )
    if ($SkipNotification) {
        $script:notificationStatus = 'skipped'
        Write-RunLog "$LogLabel notification skipped by request."
        return
    }
    try {
        Send-NtfyNotification -Title $Title -Message $Message -Priority $Priority -Tags $Tags
        $script:notificationStatus = 'delivered'
        Write-RunLog "$LogLabel notification delivered."
    }
    catch {
        $script:notificationStatus = 'failed'
        Write-RunLog "$LogLabel notification could not be delivered: $($_.Exception.Message)"
    }
}

function Test-RepairableCollectorFailure {
    param([Parameter(Mandatory = $true)][string[]]$Lines)
    $text = $Lines -join "`n"
    if ($text -match 'DEVICE_UI_BLOCKED|DEVICE_CONNECTION_LOST|ADB_DEVICE_CONNECTION_ERROR|当前不是 device 状态|固定设备 .*未连接|device .+ not found|no devices/emulators found|device offline|device unauthorized|transport.+closed') {
        return $false
    }
    $patterns = @(
        'GetApps 页面显示网络错误',
        'GetApps 分类列表显示网络错误',
        'GetApps 应用详情显示网络错误',
        '无法回到榜单首屏',
        '排名不连续',
        '采集后缺少排名',
        '重试 \d+ 次后仍失败',
        '无法读取稳定的 UIAutomator XML',
        '未发现新条目，且未确认列表到底',
        '未达到目标且未确认列表到底',
        '分类入口未能打开应用列表',
        'GetApps 未显示底部游戏入口',
        'GetApps 未显示游戏入口',
        '多次尝试后仍无法稳定打开应用',
        '页面找不到控件',
        '地区页找不到',
        '无法打开系统地区',
        '截图失败：ADB 超时',
        'GADC 网络前置失败',
        'GADC Wi-Fi',
        'GADC Clash VPN',
        'GADC 无法开启 Clash VPN',
        'GADC 外网连通性测试失败'
    )
    foreach ($pattern in $patterns) {
        if ($text -match $pattern) {
            return $true
        }
    }
    return $false
}

function Get-CollectorFailureSummary {
    param([Parameter(Mandatory = $true)][string[]]$Lines)
    $errors = @($Lines | Where-Object { $_ -match '错误：|Traceback|FAILED|Error' })
    if ($errors.Count -gt 0) {
        return (($errors | Select-Object -Last 3) -join '；')
    }
    return (($Lines | Select-Object -Last 3) -join '；')
}

function Resolve-ConfiguredAdb {
    $adbProperty = $collectionConfig.PSObject.Properties['adb_path']
    $configured = if ($adbProperty) { [string]$adbProperty.Value } else { '' }
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($configured)) {
        $candidate = $configured
        if (-not [System.IO.Path]::IsPathRooted($candidate)) {
            $candidate = Join-Path $collectorDirectory $candidate
        }
        $candidates += $candidate
    }
    $candidates += (Join-Path $collectorDirectory '.tools\platform-tools\adb.exe')
    $candidates += (Join-Path $collectorDirectory '.tools\platform-tools\adb')
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }
    $command = Get-Command adb -ErrorAction SilentlyContinue
    if ($command) {
        return $command.Source
    }
    throw '自动恢复停止：找不到 adb；恢复路径与采集器使用相同的解析顺序。'
}

function Resolve-GetAppsPackage {
    param(
        [Parameter(Mandatory = $true)][string]$Adb,
        [Parameter(Mandatory = $true)][string]$Serial
    )
    $configuredProperty = $collectionConfig.PSObject.Properties['getapps_package']
    $configured = if ($configuredProperty) { [string]$configuredProperty.Value } else { '' }
    if (-not [string]::IsNullOrWhiteSpace($configured)) {
        return $configured
    }
    $packageOutput = & $Adb -s $Serial shell pm list packages 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "自动恢复停止：无法读取设备上的 GetApps 包列表：$($packageOutput -join '; ')"
    }
    $packageMatches = @(
        $packageOutput | ForEach-Object {
            $line = $_.ToString().Trim()
            if ($line -match '^package:(.+)$') {
                $package = $Matches[1]
                if ($package.ToLowerInvariant().Contains('mipicks') -or $package.ToLowerInvariant().Contains('xiaomi.market')) {
                    $package
                }
            }
        }
    )
    if ($packageMatches.Count -eq 0) {
        throw '自动恢复停止：未找到 GetApps 包；请在 config.json 设置 getapps_package。'
    }
    return [string]$packageMatches[0]
}

function Resolve-ClashPackage {
    $configuredProperty = $collectionConfig.PSObject.Properties['clash_package']
    $configured = if ($configuredProperty) { [string]$configuredProperty.Value } else { '' }
    if (-not [string]::IsNullOrWhiteSpace($configured)) {
        return $configured.Trim()
    }
    return 'com.github.metacubex.clash.meta'
}

function Test-NetworkRecoveryReason {
    param([Parameter(Mandatory = $true)][string]$Reason)
    $networkPatterns = @(
        'GetApps 页面显示网络错误',
        'GetApps 分类列表显示网络错误',
        'GetApps 应用详情显示网络错误',
        'GADC 网络前置失败',
        'GADC Wi-Fi',
        'GADC Clash VPN',
        'GADC 无法开启 Clash VPN',
        'GADC 外网连通性测试失败'
    )
    foreach ($pattern in $networkPatterns) {
        if ($Reason -match $pattern) {
            return $true
        }
    }
    return $false
}

function Assert-NoDeviceUiBlock {
    param(
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Mandatory = $true)][string]$Context
    )
    $text = $Lines -join "`n"
    $connectionLost = $text -match 'ADB_DEVICE_CONNECTION_ERROR|当前不是 device 状态|固定设备 .*未连接|device .+ not found|no devices/emulators found|device offline|device unauthorized|transport.+closed'
    $uiBlocked = $text -match 'DEVICE_UI_BLOCKED'
    if (-not ($connectionLost -or $uiBlocked)) { return }
    $failureSummary = Get-CollectorFailureSummary -Lines $Lines
    $script:deviceBlocked = $true
    $errorType = if ($connectionLost) { 'DEVICE_CONNECTION_LOST' } else { 'DEVICE_UI_BLOCKED' }
    $script:deviceError = [pscustomobject]@{
        type = $errorType
        message = $failureSummary
        serial = [string]$collectionConfig.device_serial
        requires_user_action = $true
    }
    if ($connectionLost) {
        throw "DEVICE_CONNECTION_LOST：$Context：$failureSummary；需要重新连接固定红米设备，停止网络重试与自动重启 GetApps。"
    }
    throw "DEVICE_UI_BLOCKED：$Context：$failureSummary；需要人工解锁或排除设备界面阻塞，停止网络重试与自动重启 GetApps。"
}

function Invoke-NetworkPreflight {
    param(
        [Parameter(Mandatory = $true)][string]$Context
    )
    $lastOutput = @()
    for ($networkAttempt = 1; $networkAttempt -le $maxRecoveryAttempts; $networkAttempt++) {
        Assert-RunDateCurrent
        Push-Location $collectorDirectory
        try {
            $lastOutput = @(& python .\collector.py network-check --config .\config.json --wifi 'US2_5G' --require-cmfa 2>&1)
            $networkExitCode = $LASTEXITCODE
        }
        finally {
            Pop-Location
        }
        Assert-RunDateCurrent
        Assert-NoDeviceUiBlock -Lines @($lastOutput | ForEach-Object { $_.ToString() }) -Context "$Context 网络前置"
        if ($networkExitCode -eq 0) {
            Assert-RunDateCurrent
            Write-RunLog "$Context 网络前置通过（第 $networkAttempt/$maxRecoveryAttempts 次）：$($lastOutput | Select-Object -Last 1)"
            return
        }
        $detail = ($lastOutput | Select-Object -Last 3) -join '; '
        Write-RunLog "$Context 网络前置失败（第 $networkAttempt/$maxRecoveryAttempts 次）：$detail"
        if ($networkAttempt -lt $maxRecoveryAttempts) {
            $delay = [int][Math]::Min(30, 5 * [Math]::Pow(2, $networkAttempt - 1))
            Write-RunLog "$Context 网络前置将在 $delay 秒后重试。"
            Start-Sleep -Seconds $delay
            Assert-RunDateCurrent
        }
    }
    Assert-RunDateCurrent
    throw "$Context 网络前置在 $maxRecoveryAttempts 次尝试后仍未通过：$(($lastOutput | Select-Object -Last 3) -join '; ')"
}

function Invoke-CollectionRecovery {
    param(
        [Parameter(Mandatory = $true)][int]$Attempt,
        [Parameter(Mandatory = $true)][string]$Reason
    )
    Assert-RunDateCurrent
    $serial = [string]$collectionConfig.device_serial
    if (-not $serial) {
        throw '自动恢复停止：config.json 未配置固定设备序列号。'
    }
    $adb = Resolve-ConfiguredAdb
    $stateOutput = & $adb -s $serial get-state 2>&1
    $stateExitCode = $LASTEXITCODE
    $state = ([string]($stateOutput | Select-Object -Last 1)).Trim()
    Assert-RunDateCurrent
    if ($stateExitCode -ne 0 -or $state -ne 'device') {
        throw "自动恢复停止：设备 $serial 当前不是 device 状态（$state）。"
    }

    Write-RunLog "自动恢复第 $Attempt 次：$Reason"
    $networkRecovery = Test-NetworkRecoveryReason -Reason $Reason
    if ($networkRecovery) {
        Push-Location $collectorDirectory
        try {
            $clashStopOutput = @(& python .\collector.py stop-clash --config .\config.json 2>&1)
            $clashStopExitCode = $LASTEXITCODE
        }
        finally {
            Pop-Location
        }
        Assert-RunDateCurrent
        Assert-NoDeviceUiBlock -Lines @($clashStopOutput | ForEach-Object { $_.ToString() }) -Context '网络恢复退出 Clash'
        if ($clashStopExitCode -ne 0) {
            throw "网络恢复停止：Clash 进程退出或 VPN 断开未验证：$($clashStopOutput -join '; ')"
        }
        Write-RunLog "网络错误恢复：$($clashStopOutput -join '; ')；不重复执行网络前置。"
    }

    $settingsStopOutput = & $adb -s $serial shell am force-stop com.android.settings 2>&1
    Assert-RunDateCurrent
    if ($LASTEXITCODE -ne 0) {
        Write-RunLog "自动恢复提示：无法重置系统设置页（继续尝试）：$($settingsStopOutput -join '; ')"
    }

    $getAppsPackage = Resolve-GetAppsPackage -Adb $adb -Serial $serial
    Assert-RunDateCurrent
    $stopOutput = & $adb -s $serial shell am force-stop $getAppsPackage 2>&1
    $stopExitCode = $LASTEXITCODE
    Assert-RunDateCurrent
    if ($stopExitCode -ne 0) {
        throw "自动恢复停止：无法停止 GetApps $getAppsPackage：$($stopOutput -join '; ')"
    }
    Write-RunLog "自动恢复：已完全退出 GetApps $getAppsPackage。"
    Write-RunLog '自动恢复：不重复执行网络前置，遵循任务开始时一次性 VPN 前置策略。'
    Start-Sleep -Seconds 2
    Assert-RunDateCurrent
    $launchOutput = & $adb -s $serial shell monkey -p $getAppsPackage 1 2>&1
    $launchExitCode = $LASTEXITCODE
    Assert-RunDateCurrent
    if ($launchExitCode -ne 0) {
        throw "自动恢复停止：无法重启 GetApps $getAppsPackage：$($launchOutput -join '; ')"
    }
    $delay = [int][Math]::Min(30, 5 * [Math]::Pow(2, $Attempt - 1))
    Write-RunLog "自动恢复已重启 GetApps，等待 $delay 秒后续跑。"
    Start-Sleep -Seconds $delay
    Assert-RunDateCurrent
}

function Set-ConsistencyResult {
    param(
        [Parameter(Mandatory = $true)]$CollectorResult
    )
    $script:consistencySuspiciousGroups = @($CollectorResult.consistency_suspicious_groups)
    if ($script:consistencySuspiciousGroups.Count -eq 0) {
        return
    }
    $consistencyDetail = (@($script:consistencySuspiciousGroups) | ConvertTo-Json -Compress -Depth 6)
    Write-RunLog "榜单一致性告警：$consistencyDetail"
    if ($SkipNotification) {
        return
    }
    try {
        Send-NtfyNotification -Title 'GADC consistency warning' -Message "GetApps $sheetName 检测到榜单重叠异常，可能选错品类或页面：$consistencyDetail" -Priority 4 -Tags 'warning,mag'
        Write-RunLog 'Consistency warning notification delivered.'
    }
    catch {
        Write-RunLog "Consistency warning notification could not be delivered: $($_.Exception.Message)"
    }
}

# Device UI sanity gate.
# An ANR/crash dialog ("系统界面没有响应", "isn't responding", ...) overlays the whole
# screen and masquerades as selector drift: the collector reports 页面找不到控件 /
# 未显示游戏入口 while the real UI underneath is fine.  These helpers detect such
# dialogs and dismiss them before each collector attempt; every failure here is
# advisory and must never block collection.
function Find-DeviceBlockingDialog {
    param(
        [Parameter(Mandatory = $true)][string]$XmlText
    )
    # Feature text is matched case-insensitively as a substring; button labels are
    # matched exactly so unrelated rows containing 等待/确定 are never tapped.
    $blockingTexts = @(
        '没有响应',
        '无响应',
        'is not responding',
        "isn't responding",
        '已停止运行',
        'stopped working',
        'keeps stopping',
        'has stopped'
    )
    $waitButtonTexts = @('等待', 'Wait')
    $dismissButtonTexts = @('确定', 'OK', '关闭应用', '关闭', 'Close app', 'Close')

    try {
        $document = [xml]$XmlText
    }
    catch {
        throw "设备界面 XML 无法解析：$($_.Exception.Message)"
    }

    $nodeList = @($document.SelectNodes('//node'))
    $dialogText = ''
    foreach ($node in $nodeList) {
        $nodeText = [string]$node.GetAttribute('text')
        if ([string]::IsNullOrWhiteSpace($nodeText)) { continue }
        foreach ($blockingText in $blockingTexts) {
            if ($nodeText.IndexOf($blockingText, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $dialogText = $nodeText
                break
            }
        }
        if ($dialogText) { break }
    }
    if (-not $dialogText) { return $null }

    $buttons = @()
    foreach ($node in $nodeList) {
        $nodeText = [string]$node.GetAttribute('text')
        if ([string]::IsNullOrWhiteSpace($nodeText)) { continue }
        $buttonKind = ''
        if ($waitButtonTexts -contains $nodeText) { $buttonKind = 'wait' }
        elseif ($dismissButtonTexts -contains $nodeText) { $buttonKind = 'dismiss' }
        if (-not $buttonKind) { continue }
        $boundsMatch = [regex]::Match([string]$node.GetAttribute('bounds'), '^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$')
        if (-not $boundsMatch.Success) { continue }
        $tapX = [int][Math]::Floor((([int]$boundsMatch.Groups[1].Value) + ([int]$boundsMatch.Groups[3].Value)) / 2)
        $tapY = [int][Math]::Floor((([int]$boundsMatch.Groups[2].Value) + ([int]$boundsMatch.Groups[4].Value)) / 2)
        $buttons += [pscustomobject]@{ text = $nodeText; kind = $buttonKind; x = $tapX; y = $tapY }
    }

    $selectedButton = $buttons | Where-Object { $_.kind -eq 'wait' } | Select-Object -First 1
    if ($null -eq $selectedButton) {
        $selectedButton = $buttons | Where-Object { $_.kind -eq 'dismiss' } | Select-Object -First 1
    }
    return [pscustomobject]@{
        dialog_text = $dialogText
        button_text = if ($selectedButton) { $selectedButton.text } else { '' }
        button_kind = if ($selectedButton) { $selectedButton.kind } else { '' }
        x = if ($selectedButton) { $selectedButton.x } else { 0 }
        y = if ($selectedButton) { $selectedButton.y } else { 0 }
    }
}

function Copy-DeviceUiEvidence {
    param(
        [Parameter(Mandatory = $true)][string]$SourcePath,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Directory,
        [Parameter(Mandatory = $true)][string]$RunDate
    )
    if ([string]::IsNullOrWhiteSpace($Directory)) { return '' }
    try {
        [System.IO.Directory]::CreateDirectory($Directory) | Out-Null
        $evidencePath = Join-Path $Directory ("ui-sanity-{0}-{1}.xml" -f $RunDate, (Get-Date -Format 'HHmmss'))
        Copy-Item -LiteralPath $SourcePath -Destination $evidencePath -Force
        return $evidencePath
    }
    catch {
        return ''
    }
}

function Invoke-DeviceUiSanityCheck {
    param(
        [Parameter(Mandatory = $true)][string]$Adb,
        [Parameter(Mandatory = $true)][string]$Serial,
        [Parameter(Mandatory = $true)][scriptblock]$Log,
        [string]$RunDate = (Get-Date -Format 'yyyyMMdd'),
        [string]$DumpRemotePath = '/sdcard/gadc_ui_sanity.xml',
        [string]$EvidenceDirectory = ''
    )
    $result = [pscustomobject]@{
        action = 'none'
        dialog_text = ''
        button_text = ''
        detail = ''
        evidence_path = ''
        check_scope = 'anr_crash_dialog'
        keyguard_observed = $false
    }
    $localDumpPath = Join-Path ([System.IO.Path]::GetTempPath()) ("gadc-ui-sanity-{0}.xml" -f $RunDate)
    try {
        $dumpOutput = @(& $Adb -s $Serial shell uiautomator dump $DumpRemotePath 2>&1)
        $dumpedLines = @($dumpOutput | Where-Object { "$_" -match 'dumped to' })
        if ($LASTEXITCODE -ne 0 -or $dumpedLines.Count -eq 0) {
            $result.action = 'dump_failed'
            $result.detail = "无法导出设备界面快照（$($dumpOutput -join '; ')）"
            & $Log "设备UI自查：$($result.detail)，跳过本次检查。"
            return $result
        }
        $pullOutput = @(& $Adb -s $Serial pull $DumpRemotePath $localDumpPath 2>&1)
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $localDumpPath -PathType Leaf)) {
            $result.action = 'dump_failed'
            $result.detail = "无法读取设备界面快照（$($pullOutput -join '; ')）"
            & $Log "设备UI自查：$($result.detail)，跳过本次检查。"
            return $result
        }

        $dialog = $null
        $parseError = ''
        try {
            $xmlText = [System.IO.File]::ReadAllText($localDumpPath, [System.Text.Encoding]::UTF8)
            $dialog = Find-DeviceBlockingDialog -XmlText $xmlText
        }
        catch {
            $parseError = $_.Exception.Message
        }
        if ($parseError) {
            $result.action = 'dump_failed'
            $result.detail = $parseError
            $result.evidence_path = Copy-DeviceUiEvidence -SourcePath $localDumpPath -Directory $EvidenceDirectory -RunDate $RunDate
            & $Log "设备UI自查：界面快照解析失败（$parseError），跳过本次检查。"
            return $result
        }
        if ($null -eq $dialog) {
            # This check handles ANR/crash dialogs only. Keyguard is recorded
            # as an observation and left to the collector readiness check.
            $document = [xml]$xmlText
            $keyguardNodes = @($document.SelectNodes('//node') | Where-Object {
                [string]$_.GetAttribute('resource-id') -match 'keyguard' -or
                [string]$_.GetAttribute('class') -match 'keyguard'
            })
            if ($keyguardNodes.Count -gt 0) {
                $result.action = 'keyguard_observed'
                $result.keyguard_observed = $true
                $result.detail = '界面快照含 Keyguard；交由采集器检查唤醒与解锁状态'
                $result.evidence_path = Copy-DeviceUiEvidence -SourcePath $localDumpPath -Directory $EvidenceDirectory -RunDate $RunDate
                & $Log "设备UI自查：未发现 ANR/崩溃对话框；$($result.detail)。"
            }
            else {
                & $Log '设备UI自查：未发现 ANR/崩溃对话框；尚未验证设备已亮屏、已解锁或目标页面可见。'
            }
            return $result
        }

        $result.dialog_text = $dialog.dialog_text
        $result.button_text = $dialog.button_text
        $result.evidence_path = Copy-DeviceUiEvidence -SourcePath $localDumpPath -Directory $EvidenceDirectory -RunDate $RunDate
        if ([string]::IsNullOrWhiteSpace($dialog.button_text)) {
            $result.action = 'unresolved'
            $result.detail = '检测到阻塞对话框但未找到可点击按钮'
            & $Log "设备UI自查：检测到「$($dialog.dialog_text)」对话框，但未找到可点击按钮（等待/确定），请人工检查设备。"
            return $result
        }

        & $Log "设备UI自查：检测到「$($dialog.dialog_text)」对话框，点击「$($dialog.button_text)」（$($dialog.x),$($dialog.y)）清除。"
        $tapOutput = @(& $Adb -s $Serial shell input tap $dialog.x $dialog.y 2>&1)
        if ($LASTEXITCODE -ne 0) {
            $result.action = 'unresolved'
            $result.detail = "点击「$($dialog.button_text)」失败（$($tapOutput -join '; ')）"
            & $Log "设备UI自查：$($result.detail)，请人工检查设备。"
            return $result
        }
        Start-Sleep -Seconds 2

        $verifyOutput = @(& $Adb -s $Serial shell uiautomator dump $DumpRemotePath 2>&1)
        $verifyDumpedLines = @($verifyOutput | Where-Object { "$_" -match 'dumped to' })
        $verifyOk = $LASTEXITCODE -eq 0 -and $verifyDumpedLines.Count -gt 0
        if ($verifyOk) {
            $verifyPull = @(& $Adb -s $Serial pull $DumpRemotePath $localDumpPath 2>&1)
            $verifyOk = $LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $localDumpPath -PathType Leaf)
        }
        if (-not $verifyOk) {
            $result.action = 'unresolved'
            $result.detail = '点击后无法完成复检'
            & $Log "设备UI自查：已点击「$($dialog.button_text)」但无法完成复检，请人工检查设备。"
            return $result
        }
        $verifyDialog = $null
        $verifyParseError = ''
        try {
            $verifyXmlText = [System.IO.File]::ReadAllText($localDumpPath, [System.Text.Encoding]::UTF8)
            $verifyDialog = Find-DeviceBlockingDialog -XmlText $verifyXmlText
        }
        catch {
            $verifyParseError = $_.Exception.Message
        }
        if ($verifyParseError -or $null -ne $verifyDialog) {
            $result.action = 'unresolved'
            $result.detail = if ($verifyParseError) { '点击后复检解析失败' } else { "点击后对话框仍在（$($verifyDialog.dialog_text)）" }
            & $Log "设备UI自查：点击「$($dialog.button_text)」后未能确认对话框消失（$($result.detail)），请人工检查设备。"
            return $result
        }
        $result.action = 'dismissed'
        $result.detail = '对话框已关闭，复检通过'
        & $Log "设备UI自查：已点击「$($dialog.button_text)」关闭「$($dialog.dialog_text)」，复检确认对话框消失。"
        return $result
    }
    finally {
        Remove-Item -LiteralPath $localDumpPath -Force -ErrorAction SilentlyContinue
    }
}


function Invoke-CollectorRun {
    param(
        [Parameter(Mandatory = $true)][string]$Context
    )
    if ($SettlementOnly) {
        throw '历史结算禁止执行手机采集；只能校验并同步已有历史 CSV。'
    }
    $localRunResult = $null
    $localSkippedRegions = @()
    $localCompletedGroupCount = 0
    $collectionSucceeded = $false

    for ($collectorAttempt = 1; $collectorAttempt -le ($maxRecoveryAttempts + 1); $collectorAttempt++) {
        Assert-RunDateCurrent
        # Device UI sanity gate before every attempt: a stale ANR/crash overlay
        # covers the whole UI tree and would otherwise be blamed on selector drift.
        if (-not [string]::IsNullOrWhiteSpace([string]$collectionConfig.device_serial)) {
            try {
                $deviceUiSanity = Invoke-DeviceUiSanityCheck -Adb (Resolve-ConfiguredAdb) -Serial ([string]$collectionConfig.device_serial) -Log { param($message) Write-RunLog $message } -EvidenceDirectory $logDirectory -RunDate $runDate
                if ($deviceUiSanity.action -eq 'dismissed') {
                    if (-not $SkipNotification) {
                        try {
                            Send-NtfyNotification -Title 'GADC device UI healed' -Message "GetApps $sheetName：检测到设备阻塞对话框「$($deviceUiSanity.dialog_text)」，已自动点击「$($deviceUiSanity.button_text)」清除，采集继续。" -Priority 3 -Tags 'white_check_mark,wrench'
                            Write-RunLog 'Device UI heal notification delivered.'
                        }
                        catch {
                            Write-RunLog "Device UI heal notification could not be delivered: $($_.Exception.Message)"
                        }
                    }
                }
                elseif ($deviceUiSanity.action -eq 'unresolved') {
                    if (-not $SkipNotification) {
                        try {
                            Send-NtfyNotification -Title 'GADC device UI blocked' -Message "GetApps $sheetName：检测到设备阻塞对话框「$($deviceUiSanity.dialog_text)」，自动清除未成功（$($deviceUiSanity.detail)），请关注本次运行。" -Priority 4 -Tags 'warning,eyes'
                            Write-RunLog 'Device UI blocked notification delivered.'
                        }
                        catch {
                            Write-RunLog "Device UI blocked notification could not be delivered: $($_.Exception.Message)"
                        }
                    }
                }
            }
            catch {
                Write-RunLog "设备UI自查异常（继续采集）：$($_.Exception.Message)"
            }
            Assert-RunDateCurrent
        }
        $collectorOutput = [System.Collections.Generic.List[string]]::new()
        Write-RunLog "$Context：开始 collector attempt $collectorAttempt/$($maxRecoveryAttempts + 1)。"
        Push-Location $collectorDirectory
        try {
            & python -u .\collector.py @collectorArguments 2>&1 |
                ForEach-Object {
                    $line = $_.ToString()
                    $collectorOutput.Add($line)
                    Write-RunLog $line
                    if ($line.StartsWith('GADC_RUN_STARTED ')) {
                        $startedRun = $line.Substring('GADC_RUN_STARTED '.Length) | ConvertFrom-Json
                        if ($startedRun.PSObject.Properties['run_id'] -and -not [string]::IsNullOrWhiteSpace([string]$startedRun.run_id)) {
                            $script:planRunId = [string]$startedRun.run_id
                        }
                    }
                    if ($line.StartsWith('GADC_RUN_RESULT ')) {
                        $localRunResult = $line.Substring('GADC_RUN_RESULT '.Length) | ConvertFrom-Json
                        if ($localRunResult.PSObject.Properties['run_id']) {
                            $script:planRunId = [string]$localRunResult.run_id
                        }
                        if ($localRunResult.PSObject.Properties['skipped_regions']) {
                            $localSkippedRegions = @($localRunResult.skipped_regions)
                        }
                    }
                    if ($line -match '^\[(?<region>[^/\]]+)/(?<category>[^\]]+)\]\s+采集\s+(?<count>\d+)\s+条$') {
                        $localCompletedGroupCount += 1
                        $region = $Matches.region
                        $category = $Matches.category
                        $count = $Matches.count
                        if (-not $SkipNotification) {
                            try {
                                Send-NtfyNotification -Title 'GADC group completed' -Message "GetApps $sheetName：$region / $category 已完成 Top $count（本次 $localCompletedGroupCount 组）。" -Priority 3 -Tags 'chart_with_upwards_trend,white_check_mark'
                                Write-RunLog "Progress notification delivered: $region/$category."
                            }
                            catch {
                                Write-RunLog "Progress notification could not be delivered: $($_.Exception.Message)"
                            }
                        }
                    }
                }
            $collectionExitCode = $LASTEXITCODE
        }
        finally {
            Pop-Location
        }

        Assert-RunDateCurrent

        if ($collectionExitCode -eq 0) {
            $collectionSucceeded = $true
            break
        }

        $failureSummary = Get-CollectorFailureSummary -Lines $collectorOutput.ToArray()
        Assert-NoDeviceUiBlock -Lines $collectorOutput.ToArray() -Context $Context
        if ($collectorAttempt -gt $maxRecoveryAttempts -or -not (Test-RepairableCollectorFailure -Lines $collectorOutput.ToArray())) {
            throw "collector.py exited with code $collectionExitCode：$failureSummary"
        }
        Write-RunLog "$Context：collector.py exited with code $collectionExitCode，判定为可恢复错误：$failureSummary"
        if (-not $SkipNotification) {
            try {
                Send-NtfyNotification -Title 'GADC recovering' -Message "GetApps $sheetName 检测到可恢复采集异常，将自动纠正并重跑（第 $collectorAttempt/$maxRecoveryAttempts 次）：$failureSummary" -Priority 4 -Tags 'arrows_counterclockwise,warning'
                Write-RunLog 'Recovery notification delivered.'
            }
            catch {
                Write-RunLog "Recovery notification could not be delivered: $($_.Exception.Message)"
            }
        }
        Invoke-CollectionRecovery -Attempt $collectorAttempt -Reason $failureSummary
    }

    if (-not $collectionSucceeded) {
        throw "$Context：采集自动恢复 $maxRecoveryAttempts 次后仍未完成。"
    }
    return [pscustomobject]@{
        run_result = $localRunResult
        skipped_regions = @($localSkippedRegions)
        completed_groups = $localCompletedGroupCount
        complete = if ($localRunResult -and $localRunResult.PSObject.Properties['complete']) { [bool]$localRunResult.complete } else { $false }
        publishable = if ($localRunResult -and $localRunResult.PSObject.Properties['publishable']) { [bool]$localRunResult.publishable } else { $false }
        accepted_with_gaps = if ($localRunResult -and $localRunResult.PSObject.Properties['accepted_with_gaps']) { [bool]$localRunResult.accepted_with_gaps } else { $false }
        gap_groups = if ($localRunResult -and $localRunResult.PSObject.Properties['gap_groups']) { @($localRunResult.gap_groups) } else { @() }
        rejected_groups = if ($localRunResult -and $localRunResult.PSObject.Properties['rejected_groups']) { @($localRunResult.rejected_groups) } else { @() }
        missing_groups = if ($localRunResult -and $localRunResult.PSObject.Properties['missing_groups']) { @($localRunResult.missing_groups) } else { @() }
        consistency_suspicious_groups = if ($localRunResult -and $localRunResult.PSObject.Properties['consistency']) { @($localRunResult.consistency.suspicious_groups) } else { @() }
    }
}

function Get-FeishuSyncError {
    param(
        [AllowEmptyCollection()][string[]]$Lines = @(),
        [string]$FallbackMessage = ''
    )
    $envelope = $null
    $candidates = @($Lines | Where-Object { $_ -match '^GADC_SYNC_ERROR\s+' } | Select-Object -Last 1)
    if ($candidates.Count -gt 0) {
        try {
            $envelope = ($candidates[0] -replace '^GADC_SYNC_ERROR\s+', '') | ConvertFrom-Json
        }
        catch {}
    }
    if ($null -eq $envelope) {
        # Older sync runners print the CLI error as an indented JSON block.
        # Accept that form as well so an interrupted upgrade retains the hint.
        $legacyText = (($Lines -join "`n").Trim() -replace '^错误：\s*', '')
        try {
            $envelope = $legacyText | ConvertFrom-Json
        }
        catch {}
    }
    $errorObject = Get-ObjectPropertyValue $envelope 'error'
    if ($null -eq $errorObject) {
        $errorObject = $envelope
    }
    $errorType = [string](Get-ObjectPropertyValue $errorObject 'type')
    $subtype = [string](Get-ObjectPropertyValue $errorObject 'subtype')
    $message = [string](Get-ObjectPropertyValue $errorObject 'message')
    $hint = [string](Get-ObjectPropertyValue $errorObject 'hint')
    if ([string]::IsNullOrWhiteSpace($errorType)) { $errorType = 'sync' }
    if ([string]::IsNullOrWhiteSpace($message)) { $message = $FallbackMessage }
    return [pscustomobject]@{
        type = $errorType
        subtype = $subtype
        message = $message
        hint = $hint
        identity = [string](Get-ObjectPropertyValue $envelope 'identity')
        permission_violations = Get-ObjectPropertyValue $errorObject 'permission_violations'
        requires_user_action = ($errorType -in @('authentication', 'permission'))
    }
}

function Format-FeishuSyncError {
    param([Parameter(Mandatory = $true)][object]$ErrorDetail)
    $parts = @("type=$($ErrorDetail.type)")
    if ($ErrorDetail.subtype) { $parts += "subtype=$($ErrorDetail.subtype)" }
    if ($ErrorDetail.message) { $parts += [string]$ErrorDetail.message }
    if ($ErrorDetail.hint) { $parts += "hint=$($ErrorDetail.hint)" }
    if ($ErrorDetail.permission_violations) {
        $parts += "permission_violations=$($ErrorDetail.permission_violations | ConvertTo-Json -Depth 6 -Compress)"
    }
    return $parts -join '；'
}

function Invoke-FeishuSync {
    param(
        [Parameter(Mandatory = $true)][string]$CsvFullPath,
        [Parameter(Mandatory = $true)][string]$Context,
        [bool]$AllowRepair = $false
    )
    $maxSyncAttempts = 3
    $lastSyncError = ''
    $syncAttemptsUsed = 0
    $script:syncError = $null
    for ($syncAttempt = 1; $syncAttempt -le $maxSyncAttempts; $syncAttempt++) {
        $syncAttemptsUsed = $syncAttempt
        $attemptError = $null
        try {
            Assert-RunDateCurrent
            Write-RunLog "$Context：开始日报/周表同步 $syncAttempt/$maxSyncAttempts。CSV=$CsvFullPath"
            $syncOutput = [System.Collections.Generic.List[string]]::new()
            $dailySyncArguments = @(
                '--csv', $CsvFullPath,
                '--sheet-name', $sheetName,
                '--spreadsheet-token', $spreadsheetToken
            )
            if ($AllowRepair) {
                $dailySyncArguments += '--repair-existing'
                Write-RunLog "$Context：已启用 repair-existing；仅允许安全修复已有日期页的空尾部/重复尾部，非尾部差异仍拒绝覆盖。"
            }
            & python -u (Join-Path $collectorDirectory 'feishu_sync.py') @dailySyncArguments 2>&1 |
                ForEach-Object {
                    $line = $_.ToString()
                    $syncOutput.Add($line)
                    Write-RunLog $line
            }
            $syncExitCode = $LASTEXITCODE
            Assert-RunDateCurrent
            if ($syncExitCode -ne 0) {
                $attemptError = Get-FeishuSyncError -Lines $syncOutput.ToArray() -FallbackMessage "feishu_sync.py exited with code $syncExitCode"
                throw (Format-FeishuSyncError -ErrorDetail $attemptError)
            }
            Assert-RunDateCurrent
            $dailySummary = $syncOutput | Select-Object -Last 1 | ConvertFrom-Json
            if (-not $dailySummary.PSObject.Properties['rows']) {
                throw '日报同步没有返回可解析的 rows 结果。'
            }
            $script:dailySyncCommitted = $true

            $weeklySyncOutput = [System.Collections.Generic.List[string]]::new()
            Assert-RunDateCurrent
            & python -u (Join-Path $collectorDirectory 'feishu_sync.py') --weekly-only --spreadsheet-token $spreadsheetToken --weekly-spreadsheet-url $weeklySpreadsheetUrl --run-date $runDate --source-sheet-name $sheetName --allow-partial-history --mark-daily-to-weekly-sync 2>&1 |
                ForEach-Object {
                    $line = $_.ToString()
                    $weeklySyncOutput.Add($line)
                    Write-RunLog $line
            }
            $weeklySyncExitCode = $LASTEXITCODE
            Assert-RunDateCurrent
            if ($weeklySyncExitCode -ne 0) {
                $attemptError = Get-FeishuSyncError -Lines $weeklySyncOutput.ToArray() -FallbackMessage "周汇总同步 exited with code $weeklySyncExitCode"
                throw (Format-FeishuSyncError -ErrorDetail $attemptError)
            }
            Assert-RunDateCurrent
            $weeklySummary = $weeklySyncOutput | Select-Object -Last 1 | ConvertFrom-Json
            if (-not $weeklySummary.PSObject.Properties['published']) {
                throw '周汇总同步没有返回可解析的 published 结果。'
            }
            $script:weeklySyncCommitted = [bool]$weeklySummary.published
            $script:syncError = $null
            return [pscustomobject]@{
                daily = $dailySummary
                weekly = $weeklySummary
                sync_attempts = $syncAttempt
            }
        }
        catch {
            Assert-RunDateCurrent
            $lastSyncError = $_.Exception.Message
            if ($null -eq $attemptError) {
                $attemptError = Get-FeishuSyncError -FallbackMessage $lastSyncError
            }
            $script:syncError = $attemptError
            Write-RunLog "$Context：日报/周表同步第 $syncAttempt/$maxSyncAttempts 次失败：$lastSyncError"
            if ($attemptError.requires_user_action) {
                Write-RunLog "$Context：飞书授权或权限需要用户处理，停止本轮短间隔重试；保留 CSV 等待授权后补同步。"
                break
            }
            if ($syncAttempt -lt $maxSyncAttempts) {
                $delay = [int][Math]::Min(120, 10 * [Math]::Pow(2, $syncAttempt - 1))
                Write-RunLog "$Context：将在 $delay 秒后重试同步。"
                Start-Sleep -Seconds $delay
                Assert-RunDateCurrent
            }
        }
    }
    Assert-RunDateCurrent
    throw "$Context：日报/周表同步 $syncAttemptsUsed 次均失败：$lastSyncError"
}

function Invoke-RedLaunchValidation {
    param()
    $validatorPath = Join-Path $collectorDirectory 'external_red_validator.py'
    $validationOutput = [System.Collections.Generic.List[string]]::new()
    $arguments = @(
        '-u',
        $validatorPath,
        '--spreadsheet-token', $spreadsheetToken,
        '--weekly-spreadsheet-url', $weeklySpreadsheetUrl,
        '--appbrain-key-path', $appbrainKeyPath,
        '--appbrain-cache-path', $appbrainCachePath,
        '--appbrain-monthly-limit', '500',
        '--appbrain-cache-ttl-days', '30'
    )
    try {
        Assert-RunDateCurrent
        Write-RunLog '日报和周表已发布，开始仅针对红色行复核上线日期。'
        & python @arguments 2>&1 | ForEach-Object {
            $line = $_.ToString()
            $validationOutput.Add($line)
            Write-RunLog $line
        }
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) {
            return New-RedLaunchValidationFailure "external_red_validator.py exited with code $exitCode"
        }
        $result = ($validationOutput | Select-Object -Last 1 | ConvertFrom-Json)
        if (-not $result.PSObject.Properties['ok'] -or -not [bool]$result.ok) {
            return New-RedLaunchValidationFailure 'external_red_validator.py 未返回 ok=true。'
        }
        $appbrain = $result.appbrain
        Write-RunLog "红色上线日期复核完成：红色 $($result.red_rows) 行，降级黄色 $($result.remove_red) 行，疑似非新包 $($result.suspected_non_new) 行；AppBrain 本月 $($appbrain.used)/$($appbrain.limit)，缓存命中 $($appbrain.cache_hits)，本次请求 $($appbrain.network_calls)。"
        Assert-RunDateCurrent
        $result | Add-Member -NotePropertyName status -NotePropertyValue 'completed' -Force
        return $result
    }
    catch {
        if ($runExpired) {
            throw
        }
        return New-RedLaunchValidationFailure $_.Exception.Message
    }
}

function Update-TableColorReadback {
    param([Parameter(Mandatory = $true)][string]$WeeklySheetName)
    # Counts are evidence, not defaults or pre-validation predictions.
    $script:dailyRedRows = $null
    $script:weeklyRedRows = $null
    $script:weeklyYellowRows = $null
    $script:dailyColorCountsStatus = 'unverified'
    $script:weeklyColorCountsStatus = 'unverified'
    $script:dailyColorAudit = $null
    $script:weeklyColorAudit = $null
    try {
        $auditPath = Join-Path $collectorDirectory 'sheet_color_audit.py'
        $output = @(& python -u $auditPath --date $runDate)
        if ($LASTEXITCODE -ne 0) { throw "颜色回读退出码 $LASTEXITCODE" }
        $report = ($output | Select-Object -Last 1 | ConvertFrom-Json)
        if ([string]$report.run_date -ne $runDate) { throw '颜色回读日期不匹配' }
        foreach ($table in @('daily', 'weekly')) {
            $audit = $report.$table
            $expected = if ($table -eq 'daily') { $sheetName } else { $WeeklySheetName }
            $expectedRows = if ($table -eq 'daily') { $dailyRows } else { $weeklyRows }
            if ([string]$audit.table -ne $table -or [string]$audit.sheet_name -ne $expected) {
                throw '颜色回读目标表不匹配'
            }
            $verified = [string]$audit.status -eq 'verified'
            if ($verified -and ($null -eq $audit.red_rows -or $null -eq $audit.yellow_rows -or
                    $null -eq $audit.export_rows -or [int]$audit.red_rows -lt 0 -or
                    [int]$audit.yellow_rows -lt 0 -or [int]$audit.export_rows -ne $expectedRows)) {
                throw '颜色回读数量不完整或与同步行数不一致'
            }
        }
        $script:dailyColorAudit = $report.daily
        $script:weeklyColorAudit = $report.weekly
        if ($report.daily.status -eq 'verified') {
            $script:dailyRedRows = [int]$report.daily.red_rows
            $script:dailyColorCountsStatus = 'verified_readback'
        }
        if ($report.weekly.status -eq 'verified') {
            $script:weeklyRedRows = [int]$report.weekly.red_rows
            $script:weeklyYellowRows = [int]$report.weekly.yellow_rows
            $script:weeklyColorCountsStatus = 'verified_readback'
        }
    }
    catch {
        Write-RunLog "日报/周表颜色回读未验证：$($_.Exception.Message)"
    }
}

function Get-WeeklyPostValidationCounts {
    param(
        [Parameter(Mandatory = $true)][object]$WeeklySummary,
        [Parameter(Mandatory = $true)][object]$ValidationResult
    )
    $sheetId = [string]$WeeklySummary.weekly_sheet_id
    if ([string]::IsNullOrWhiteSpace($sheetId) -or -not $ValidationResult.PSObject.Properties['changes']) {
        return $null
    }
    $weeklyChanges = @($ValidationResult.changes | Where-Object {
        [string]$_.table -eq 'weekly' -and [string]$_.sheet_id -eq $sheetId
    })
    $redBefore = [int]$WeeklySummary.red_rows
    if ($weeklyChanges.Count -ne $redBefore) {
        return $null
    }
    $positions = @($weeklyChanges | Select-Object -ExpandProperty row -Unique)
    if ($positions.Count -ne $redBefore -or @($weeklyChanges | Where-Object {
        [string]$_.action -notin @('keep', 'keep_conflict', 'remove_red')
    }).Count -gt 0) {
        return $null
    }
    $removed = @($weeklyChanges | Where-Object { [string]$_.action -eq 'remove_red' }).Count
    return [pscustomobject]@{
        red_rows = $redBefore - $removed
        yellow_rows = [int]$WeeklySummary.yellow_rows + $removed
        removed_rows = $removed
    }
}

function Invoke-RedLaunchValidationIncompleteMarker {
    param()
    $validatorPath = Join-Path $collectorDirectory 'external_red_validator.py'
    $arguments = @(
        '-u',
        $validatorPath,
        '--spreadsheet-token', $spreadsheetToken,
        '--weekly-spreadsheet-url', $weeklySpreadsheetUrl,
        '--mark-incomplete'
    )
    $markerOutput = [System.Collections.Generic.List[string]]::new()
    try {
        & python @arguments 2>&1 | ForEach-Object {
            $line = $_.ToString()
            $markerOutput.Add($line)
            Write-RunLog $line
        }
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) {
            return [pscustomobject]@{
                status = 'failed'
                error = "复核未完成标记脚本退出码 $exitCode"
                marked_rows = 0
            }
        }
        $result = ($markerOutput | Select-Object -Last 1 | ConvertFrom-Json)
        if (-not $result.PSObject.Properties['ok'] -or -not [bool]$result.ok) {
            return [pscustomobject]@{
                status = 'failed'
                error = '复核未完成标记脚本未返回 ok=true。'
                marked_rows = 0
            }
        }
        return [pscustomobject]@{
            status = 'completed'
            marked_rows = [int]$result.marked_rows
            red_rows = [int]$result.red_rows
        }
    }
    catch {
        return [pscustomobject]@{
            status = 'failed'
            error = $_.Exception.Message
            marked_rows = 0
        }
    }
}

function New-RedLaunchValidationFailure {
    param([Parameter(Mandatory = $true)][string]$ErrorMessage)
    $marker = Invoke-RedLaunchValidationIncompleteMarker
    $markerMessage = if ($marker.status -eq 'completed') {
        "已标记当前红色行 $($marker.marked_rows) 行"
    }
    else {
        "复核未完成标记失败：$($marker.error)"
    }
    return [pscustomobject]@{
        status = 'failed'
        error = "$ErrorMessage；$markerMessage"
        incomplete_marker = $marker
    }
}

function Set-PlanState {
    param(
        [Parameter(Mandatory = $true)][string]$Status,
        [Parameter(Mandatory = $true)][string]$Detail,
        [string]$SheetId = ''
    )
    $script:planState = $Status
    if ([string]::IsNullOrWhiteSpace($planRunId)) {
        return
    }
    Push-Location $collectorDirectory
    try {
        $arguments = @(
            '.\collector.py', 'plan', 'state', '--plan', $planPath,
            '--run-id', $planRunId, '--status', $Status, '--detail', $Detail,
            '--sheet-name', $sheetName
        )
        if (-not [string]::IsNullOrWhiteSpace($SheetId)) {
            $arguments += @('--sheet-id', $SheetId)
        }
        & python @arguments 2>&1 | ForEach-Object { Write-RunLog $_.ToString() }
        if ($LASTEXITCODE -ne 0) {
            throw "无法更新计划状态 $Status，退出码 $LASTEXITCODE"
        }
    }
    finally {
        Pop-Location
    }
}

try {
    $settlementAlreadyComplete = $false
    if ($SettlementOnly -and (Test-Path -LiteralPath $settlementStatusPath -PathType Leaf)) {
        try {
            $existingSettlementState = Get-Content -Raw -LiteralPath $settlementStatusPath | ConvertFrom-Json
            $existingStatus = [string](Get-ObjectPropertyValue $existingSettlementState 'status')
            $existingRunId = [string](Get-ObjectPropertyValue $existingSettlementState 'run_id')
            $settlementRunIdMatches = [string]::IsNullOrWhiteSpace($existingRunId) -or
                $existingRunId -like ("rank-{0}-*" -f $runDate)
            $existingDataComplete = [bool](Get-ObjectPropertyValue $existingSettlementState 'data_complete')
            $existingDailyStatus = [string](Get-ObjectPropertyValue $existingSettlementState 'daily_status')
            $existingWeeklyStatus = [string](Get-ObjectPropertyValue $existingSettlementState 'weekly_status')
            $existingWeeklyPublished = [bool](Get-ObjectPropertyValue $existingSettlementState 'weekly_published')
            $existingRetryPending = [bool](Get-ObjectPropertyValue $existingSettlementState 'retry_pending')
            $existingPlanStatus = [string](Get-ObjectPropertyValue $existingSettlementState 'plan_status')
            $existingAcceptanceState = [string](Get-ObjectPropertyValue $existingSettlementState 'acceptance_state')
            $settlementAlreadyComplete =
                ($settlementRunIdMatches -and
                    $existingDataComplete -and
                    $existingDailyStatus -eq 'completed' -and
                    $existingWeeklyStatus -eq 'published' -and
                    -not $existingRetryPending -and
                    $existingPlanStatus -eq 'completed') -or
                ($settlementRunIdMatches -and
                    ($existingAcceptanceState -eq 'accepted_with_gaps' -or $existingStatus -eq 'completed_with_gaps') -and
                    $existingDailyStatus -eq 'completed' -and
                    $existingWeeklyStatus -eq 'published' -and
                    $existingWeeklyPublished -and
                    -not $existingRetryPending -and
                    $existingPlanStatus -eq 'completed_with_gaps') -or
                # Backward compatibility for status files written before the
                # completeness fields were introduced.  A legacy completed
                # run is trusted only when it had no pending retry and Feishu
                # reported both daily and weekly completion.
                ($settlementRunIdMatches -and
                    $existingStatus -eq 'completed' -and
                    $existingDailyStatus -eq 'completed' -and
                    $existingWeeklyStatus -eq 'published' -and
                    $existingWeeklyPublished -and
                    -not $existingRetryPending)
        }
        catch {
            Write-RunLog "前日状态读取失败，将执行结算检查：$($_.Exception.Message)"
        }
    }

    if ($SettlementOnly -and $settlementNoOp) {
        Write-RunLog "前日 $runDate 已确认已知缺失或已确认结算，跳过前日结算并保留原状态。"
        $scriptExitCode = 0
    }
    elseif ($settlementAlreadyComplete) {
        if ($existingAcceptanceState -eq 'accepted_with_gaps' -or $existingStatus -eq 'completed_with_gaps') {
            Write-RunLog "前日 $runDate 已按可发布但不完整完成并发布，跳过前日结算。"
        }
        else {
            Write-RunLog "前日 $runDate 已完成完整采集并发布，跳过前日结算。"
        }
    }
    elseif ($SettlementOnly -and -not $effectiveSyncExistingCsv) {
        # Do not create a synthetic old-day run. No old-date device operation
        # can recover the historical rankings that were not collected.
        $dailyStatus = 'missing_data'
        $weeklyStatus = 'not_run'
        $detail = "前日 $runDate 未发现已验证可用的历史 CSV；保留历史缺失/待处理状态，不执行网络检查、手机补采或自动恢复。"
        Write-RunLog $detail
        Write-RunStatus -Status 'historical_missing' -Detail $detail
        $scriptExitCode = 2
    }
    else {
        Write-RunStatus -Status 'running' -Detail $(if ($SettlementOnly) { "开始结算前日 $runDate。" } else { '' })
        if ($effectiveSyncExistingCsv) {
            Assert-CsvDate -CsvFullPath $syncOnlyCsv.FullName -Context '仅同步已有 CSV'
            $existingCsvCompleteness = Assert-ExistingCsvCompleteness -CsvFullPath $syncOnlyCsv.FullName
            if ($null -ne $existingCsvCompleteness) {
                $runResult = [pscustomobject]@{
                    csv = [string]$syncOnlyCsv.FullName
                    complete = [bool]$existingCsvCompleteness.complete
                    publishable = [bool]$existingCsvCompleteness.publishable
                    accepted_with_gaps = [bool]$existingCsvCompleteness.accepted_with_gaps
                    gap_groups = @($existingCsvCompleteness.gap_groups)
                    rejected_groups = @($existingCsvCompleteness.rejected_groups)
                    run_id = $ResumeRunId
                }
            }
            else {
                throw '已有 CSV 完整性校验未返回结果，拒绝发布。'
            }
            $collectionComplete = [bool]$runResult.complete
            $collectionPublishable = [bool]$runResult.publishable
            $acceptedWithGaps = [bool]$runResult.accepted_with_gaps
            $gapGroups = @($runResult.gap_groups)
            $rejectedGroups = @($runResult.rejected_groups)
            $acceptanceState = if ($acceptedWithGaps) { 'accepted_with_gaps' } elseif ($collectionComplete) { 'complete' } else { 'pending' }
            if ($runResult.PSObject.Properties['run_id'] -and
                -not [string]::IsNullOrWhiteSpace([string]$runResult.run_id)) {
                $planRunId = [string]$runResult.run_id
            }
            Write-RunLog "仅同步已有 CSV：$($syncOnlyCsv.FullName)。不执行网络检查、手机采集或自动恢复。"
        }
        else {
            Assert-RunDateCurrent
            Invoke-NetworkPreflight -Context $(if ($SettlementOnly) { '前日结算' } else { '本次运行' })
            Write-RunLog "Starting GADC collection for $sheetName."
            if (-not $SettlementOnly -and -not $SkipNotification) {
                try {
                    Send-NtfyNotification -Title 'GADC started' -Message "GetApps $sheetName 已开始执行：$regionCount 个国家 x $categoryCount 个品类，共 $($regionCount * $categoryCount) 组，每组 Top $topN。" -Priority 3 -Tags 'rocket,chart_with_upwards_trend'
                    Write-RunLog 'Start notification delivered.'
                }
                catch {
                    Write-RunLog "Start notification could not be delivered: $($_.Exception.Message)"
                }
            }
            $collectorResult = Invoke-CollectorRun -Context $(if ($SettlementOnly) { '前日结算采集' } else { '本次运行' })
            $runResult = $collectorResult.run_result
            Assert-CollectorResultDate -Result $runResult -Context $(if ($SettlementOnly) { '前日结算采集' } else { '本次采集' })
            $skippedRegions = @($collectorResult.skipped_regions)
            $collectionComplete = [bool]$collectorResult.complete -and $skippedRegions.Count -eq 0
            $collectionPublishable = [bool]$collectorResult.publishable
            $acceptedWithGaps = [bool]$collectorResult.accepted_with_gaps
            $gapGroups = @($collectorResult.gap_groups)
            $rejectedGroups = @($collectorResult.rejected_groups)
            Set-ConsistencyResult -CollectorResult $collectorResult
            $acceptanceState = if ($acceptedWithGaps) { 'accepted_with_gaps' } elseif ($collectionComplete) { 'complete' } else { 'pending' }
            if ($runResult -and $runResult.PSObject.Properties['run_id']) {
                $planRunId = [string]$runResult.run_id
            }
            if ($skippedRegions.Count -gt 0) {
                $skippedRegionText = @(
                    $skippedRegions | ForEach-Object {
                        $regionName = [string]$_.region
                        $categoryNames = @($_.categories) -join '、'
                        if ([string]::IsNullOrWhiteSpace($categoryNames)) { $regionName }
                        else { "$regionName（$categoryNames）" }
                    }
                ) -join '、'
                Write-RunLog "本次采集因网络异常跳过地区：$skippedRegionText；先按策略重试，最终仅在缺失可验证且可标注时部分发布。"
            }
        }

        if ($activePlan -and -not $planRunId -and -not $effectiveSyncExistingCsv) {
            throw '计划采集未返回运行 ID，拒绝继续同步。'
        }

        if ($activePlan -and -not $collectionComplete -and $skippedRegions.Count -gt 0 -and $networkRetryMaxAttempts -gt 0) {
            Write-RunLog "检测到网络跳过地区；先尝试补齐，最多 $networkRetryMaxAttempts 次小时重试；仍为可验证缺失时按表内缺失说明发布。"
            for ($retryIndex = 1; $retryIndex -le $networkRetryMaxAttempts; $retryIndex++) {
                $networkRetryAttempts = $retryIndex
                $retryWaitMinutes = [int]($networkRetryIntervalSeconds / 60)
                Write-RunStatus -Status 'running' -Detail "网络跳过地区等待第 $retryIndex/$networkRetryMaxAttempts 次重试，$retryWaitMinutes 分钟后再次检查；当前不发布。"
                Write-RunLog "网络跳过地区重试 $retryIndex/$networkRetryMaxAttempts：等待 $networkRetryIntervalSeconds 秒。"
                Wait-ForNetworkRetry -Seconds $networkRetryIntervalSeconds
                try {
                    Write-RunLog "网络跳过地区重试 $retryIndex：不重复执行网络前置，直接续跑未完成采集组。"
                    $retryCollectorResult = Invoke-CollectorRun -Context "网络跳过地区重试 $retryIndex"
                    $runResult = $retryCollectorResult.run_result
                    Assert-CollectorResultDate -Result $runResult -Context "网络跳过地区重试 $retryIndex"
                    $skippedRegions = @($retryCollectorResult.skipped_regions)
                    $collectionComplete = [bool]$retryCollectorResult.complete -and $skippedRegions.Count -eq 0
                    $collectionPublishable = [bool]$retryCollectorResult.publishable
                    $acceptedWithGaps = [bool]$retryCollectorResult.accepted_with_gaps
                    $gapGroups = @($retryCollectorResult.gap_groups)
                    $rejectedGroups = @($retryCollectorResult.rejected_groups)
                    Set-ConsistencyResult -CollectorResult $retryCollectorResult
                    $acceptanceState = if ($acceptedWithGaps) { 'accepted_with_gaps' } elseif ($collectionComplete) { 'complete' } else { 'pending' }
                    if (-not $runResult -or [string]::IsNullOrWhiteSpace([string]$runResult.csv)) {
                        throw '网络重试未返回新的采集 CSV。'
                    }
                    Write-RunLog "网络跳过地区重试 $retryIndex 完成采集检查：complete=$collectionComplete，剩余跳过地区 $(@($skippedRegions).Count)。"
                    if ($collectionComplete) {
                        $networkRetryResolved = $true
                        Write-RunLog "网络跳过地区重试 $retryIndex 已补齐全部采集组，允许发布。"
                        break
                    }
                }
                catch {
                    if ($runExpired -or $deviceBlocked) { throw }
                    $retryError = $_.Exception.Message
                    Write-RunLog "网络跳过地区重试 $retryIndex 未完成，继续保留未发布状态：$retryError"
                    if (-not $SkipNotification) {
                        try {
                            Send-NtfyNotification -Title 'GADC network retry pending' -Message "GetApps $sheetName 网络跳过地区第 $retryIndex/$networkRetryMaxAttempts 次补采未完成，日报/周表暂不发布：$retryError" -Priority 4 -Tags 'warning,repeat'
                            Write-RunLog 'Network retry warning notification delivered.'
                        }
                        catch {
                            Write-RunLog "Network retry warning notification could not be delivered: $($_.Exception.Message)"
                        }
                    }
                }
            }
        }

        if (-not $collectionPublishable) {
            $publishDeferred = $true
            $dailyStatus = 'not_published'
            $weeklyStatus = 'deferred'
            $planState = 'awaiting_retry'
            $missingText = if ($runResult -and $runResult.PSObject.Properties['rejected_groups']) {
                (@($runResult.rejected_groups) | ConvertTo-Json -Compress -Depth 6)
            }
            elseif ($runResult -and $runResult.PSObject.Properties['missing_groups']) {
                (@($runResult.missing_groups) | ConvertTo-Json -Compress -Depth 6)
            }
            else { '采集结果未声明完整性' }
            $pendingMessage = "GetApps $sheetName 采集结果不可安全发布，日报和周表均未发布；缺失=$missingText。"
            if ($skippedRegions.Count -gt 0) {
                $pendingMessage += " 网络跳过地区：$skippedRegionText；已重试 $networkRetryAttempts/$networkRetryMaxAttempts 次。"
            }
            Set-PlanState -Status 'awaiting_retry' -Detail $pendingMessage
            Send-OutcomeNotification -Title 'GADC incomplete; publish deferred' -Message $pendingMessage -Priority 4 -Tags 'warning,repeat' -LogLabel 'Incomplete'
            Write-RunStatus -Status 'awaiting_recovery' -Detail $pendingMessage
            $scriptExitCode = 2
        }
        else {
            $publishDeferred = $false
            $dailyStatus = 'collected'
            $acceptanceState = if ($acceptedWithGaps) { 'accepted_with_gaps' } else { 'complete' }
            $collectionDetail = if ($acceptedWithGaps) {
                "采集可发布但不完整，准备同步日报 $sheetName；缺失组将写入表内说明。"
            }
            else {
                "采集完整，准备同步日报 $sheetName。"
            }
            Write-RunStatus -Status 'running' -Detail $collectionDetail
            $csv = if ($effectiveSyncExistingCsv) {
                $syncOnlyCsv
            }
            elseif ($runResult -and $runResult.csv) {
                Get-Item -LiteralPath ([string]$runResult.csv) -ErrorAction SilentlyContinue
            }
            else {
                Get-ChildItem -Path (Join-Path $collectorDirectory 'data') -Filter ("rank-{0}-*.csv" -f $runDate) -File |
                    Sort-Object LastWriteTime -Descending |
                    Select-Object -First 1
            }
            if (-not $csv) {
                throw "No CSV was produced for $sheetName."
            }
            if ([string]::IsNullOrWhiteSpace($weeklySpreadsheetUrl)) {
                throw '未配置 weekly_spreadsheet_url，拒绝在日报完成后跳过周汇总。'
            }
            Assert-CsvDate -CsvFullPath $csv.FullName -Context '日报/周表同步'
            $syncDetail = if ($acceptedWithGaps) {
                '采集可发布但不完整，开始日报和周表发布；缺失国家/品类写入表内说明。'
            }
            else {
                '采集已完整，开始日报和周表发布。'
            }
            Set-PlanState -Status 'syncing' -Detail $syncDetail
            Write-RunStatus -Status 'running' -Detail "$syncDetail $sheetName。"
            Assert-RunDateCurrent
            $syncResult = Invoke-FeishuSync -CsvFullPath $csv.FullName -Context $(if ($SettlementOnly) { '前日结算同步' } else { '本次运行同步' }) -AllowRepair ($activePlan -or $RepairExisting -or $SettlementOnly)
            Assert-RunDateCurrent
            $summary = $syncResult.daily
            $weeklySummary = $syncResult.weekly
            $dailyRows = [int]$summary.rows
            $dailyStatus = 'synced'
            Write-RunStatus -Status 'running' -Detail "日报 $sheetName 已写入并回读，准备确认周表。"
            $weeklyPublished = [bool]$weeklySummary.published
            $weeklyRows = [int]$weeklySummary.rows
            $weeklyRedRows = [int]$weeklySummary.red_rows
            $weeklyYellowRows = [int]$weeklySummary.yellow_rows
            $historyComplete = [bool]$weeklySummary.history_complete
            $historyMissingDates = @($weeklySummary.history_missing_dates)
            $historyWarningSheets = @($weeklySummary.history_warning_sheets)
            $weeklyStatus = if ($weeklyPublished) { 'published' } elseif ($weeklySummary.publish_skipped) { 'deferred' } else { 'not_published' }
            if (-not $weeklyPublished) {
                throw "周表未发布，状态为 $weeklyStatus；保留完整 CSV，等待下一次结算。"
            }
            Write-RunStatus -Status 'running' -Detail "周表 $($weeklySummary.weekly_sheet_name) 已发布并回读。"
            $redLaunchValidation = Invoke-RedLaunchValidation
            $weeklyColorCountsStatus = 'unverified_after_validation'
            if ($redLaunchValidation.status -eq 'failed') {
                Write-RunLog "红色上线日期复核失败，不影响本次日报/周表同步：$($redLaunchValidation.error)"
            }
            else {
                $postValidationCounts = Get-WeeklyPostValidationCounts -WeeklySummary $weeklySummary -ValidationResult $redLaunchValidation
                if ($null -ne $postValidationCounts) {
                    $weeklyRedRows = [int]$postValidationCounts.red_rows
                    $weeklyYellowRows = [int]$postValidationCounts.yellow_rows
                    $weeklyColorCountsStatus = 'post_validation_derived'
                    Write-RunStatus -Status 'running' -Detail "红色应用上线日期复核完成，当前周表降级黄色 $($postValidationCounts.removed_rows) 行。"
                }
                else {
                    Write-RunLog '红色复核已完成，但当前周表红色行与逐行决策未完全匹配，红黄数量标为未核实。'
                    Write-RunStatus -Status 'running' -Detail '红色应用上线日期复核完成，当前周表红黄数量未核实。'
                }
            }
            Update-TableColorReadback -WeeklySheetName ([string]$weeklySummary.weekly_sheet_name)
            $redValidationFailed = $redLaunchValidation.status -eq 'failed'
            $finalStatus = if ($acceptedWithGaps) { 'completed_with_gaps' } elseif ($SettlementOnly) { 'settled' } else { 'completed' }
            $finalPlanStatus = if ($acceptedWithGaps) { 'completed_with_gaps' } else { 'completed' }
            $gapCount = @($gapGroups).Count
            $gapText = if ($gapCount -gt 0) {
                (@($gapGroups | ForEach-Object { "$($_.region)/$($_.category)" }) -join '、')
            }
            else {
                ''
            }
            $completionDetail = if ($acceptedWithGaps) {
                '日报和周表均已同步；有效采集已发布，缺失国家/品类已写入表内说明。'
            }
            elseif ($gapCount -gt 0) {
                "日报和周表均已同步；已采集数据发布，未采集品类已记录：$gapText。"
            }
            else {
                '日报和周表均已同步，所有计划组已完成。'
            }
            Set-PlanState -Status $finalPlanStatus -Detail $completionDetail -SheetId ([string]$summary.sheet_id)
            if ($planIsPending) {
                Remove-Item -LiteralPath $pendingPlanPath -Force
            }
            $elapsed = [math]::Round(((Get-Date) - $startedAt).TotalMinutes, 1)
            $weeklyColorText = if ($weeklyColorCountsStatus -eq 'verified_readback') { "红色=$weeklyRedRows，黄色=$weeklyYellowRows" } else { '复核后红黄数量未核实' }
            $weeklyMessage = "周汇总已写入 $($weeklySummary.weekly_sheet_name) $($weeklySummary.rows) 条（$weeklyColorText）"
            $notificationTitle = if ($redValidationFailed) { 'GADC completed; red validation incomplete' } elseif ($acceptedWithGaps) { 'GADC completed with gaps' } elseif ($SettlementOnly) { 'GADC previous day settled' } else { 'GADC completed' }
            $notificationTags = if ($redValidationFailed) { 'warning,mag' } elseif ($acceptedWithGaps) { 'warning,chart_with_upwards_trend' } else { 'chart_with_upwards_trend,white_check_mark' }
            $modeText = if ($settlementSourceCsv) { '复用前日未闭环 CSV' } elseif ($SyncExistingCsv) { '复用既有采集 CSV' } elseif ($SettlementOnly) { '前日结算' } else { '本次采集' }
            $message = if ($acceptedWithGaps) {
                $gapText = (@($gapGroups) | ConvertTo-Json -Compress -Depth 6)
                "GetApps $sheetName $modeText 已按可发布但不完整完成：日报 $($summary.rows) 条（含缺失说明 $gapCount 行）；$weeklyMessage；表内缺失=$gapText；耗时=$elapsed 分钟。"
            }
            elseif ($gapCount -gt 0) {
                "GetApps $sheetName $modeText 已完成：日报 $($summary.rows) 条；$weeklyMessage；未采集品类=$gapText（已记录，当前无需重跑）；耗时=$elapsed 分钟。"
            }
            else {
                "GetApps $sheetName $modeText 已完成：日报 $($summary.rows) 条；$weeklyMessage；耗时=$elapsed 分钟。"
            }
            if ($networkRetryResolved) {
                $message += ' 网络恢复后已补齐全部采集组并发布。'
            }
            if ($redLaunchValidation.status -eq 'failed') {
                $message += " 红色上线日期复核未完成：$($redLaunchValidation.error)。"
            }
            Send-OutcomeNotification -Title $notificationTitle -Message $message -Priority 3 -Tags $notificationTags -LogLabel 'Success'
            Assert-RunDateCurrent
            $dailyStatus = 'completed'
            Write-RunStatus -Status $finalStatus -Detail $message
            $scriptExitCode = 0
        }
    }
}
catch {
    $errorText = $_.Exception.Message
    if ($runExpired) {
        Write-RunLog "本次运行已跨日结束：$errorText"
        if ($activePlan -and $planRunId) {
            try {
                Set-PlanState -Status 'expired' -Detail $errorText
            }
            catch {
                Write-RunLog "跨日结束状态写入失败：$($_.Exception.Message)"
            }
        }
        $dailyStatus = 'expired'
        $weeklyStatus = 'not_run'
        $notificationStatus = 'skipped'
        try {
            Write-RunStatus -Status 'expired' -Detail $errorText
        }
        catch {
            Write-RunLog "跨日结束状态写入失败：$($_.Exception.Message)"
        }
        $scriptExitCode = 0
    }
    elseif ($deviceBlocked) {
        $dailyStatus = 'blocked_device'
        $weeklyStatus = 'not_run'
        $deviceErrorObject = Get-Variable -Name deviceError -ValueOnly -ErrorAction SilentlyContinue
        $deviceErrorType = if ($null -ne $deviceErrorObject -and -not [string]::IsNullOrWhiteSpace([string]$deviceErrorObject.type)) {
            [string]$deviceErrorObject.type
        }
        else {
            'DEVICE_UI_BLOCKED'
        }
        Write-RunLog "$deviceErrorType`: $errorText"
        if ($activePlan -and $planRunId) {
            try { Set-PlanState -Status 'failed' -Detail $errorText }
            catch { Write-RunLog "设备阻塞计划状态写入失败：$($_.Exception.Message)" }
        }
        Send-OutcomeNotification -Title 'GADC device blocked' -Message "GetApps $sheetName 等待人工处理设备：$errorText" -Priority 5 -Tags 'lock,warning' -LogLabel 'Device-blocked'
        Write-RunStatus -Status 'blocked_device' -Detail $errorText
        $scriptExitCode = 1
    }
    else {
        if ($collectionPublishable -and -not [string]::IsNullOrWhiteSpace($sourceCsvPath)) {
            # Collection was safe to publish, but publishing was not closed.
            # Preserve the CSV and leave the plan recoverable for settlement.
            $publishDeferred = $true
            $dailyStatus = if ($dailySyncCommitted) { 'synced' } else { 'sync_pending' }
            $weeklyStatus = if ($weeklySyncCommitted) { 'published' } else { 'sync_pending' }
            $planState = 'syncing'
            $pendingMessage = if ($acceptedWithGaps) {
                "GetApps $sheetName 采集可发布但不完整，但飞书发布未闭环：$errorText；日报已写入=$dailySyncCommitted，周表已发布=$weeklySyncCommitted；缺失组=$(@($gapGroups).Count)。"
            }
            else {
                "GetApps $sheetName 采集已完整，但飞书发布未闭环：$errorText；日报已写入=$dailySyncCommitted，周表已发布=$weeklySyncCommitted。"
            }
            Write-RunLog "PUBLISH_PENDING: $pendingMessage"
            try {
                Set-PlanState -Status 'syncing' -Detail $pendingMessage
            }
            catch {
                Write-RunLog "发布待处理状态写入失败：$($_.Exception.Message)"
            }
            Send-OutcomeNotification -Title 'GADC publish pending' -Message $pendingMessage -Priority 5 -Tags 'warning,repeat' -LogLabel 'Publish-pending'
            try {
                Write-RunStatus -Status 'publish_pending' -Detail $pendingMessage
            }
            catch {
                Write-RunLog "发布待处理状态写入失败：$($_.Exception.Message)"
            }
            $scriptExitCode = 1
        }
        else {
            Write-RunLog "FAILED: $errorText"
            if ($activePlan -and $planRunId) {
                try {
                    Set-PlanState -Status 'failed' -Detail $errorText
                }
                catch {
                    Write-RunLog "计划失败状态写入失败：$($_.Exception.Message)"
                }
            }
            Send-OutcomeNotification -Title 'GADC failed' -Message "GetApps $sheetName 执行失败：$errorText" -Priority 5 -Tags 'rotating_light,warning' -LogLabel 'Failure'
            try {
                Write-RunStatus -Status 'failed' -Detail $errorText
            }
            catch {
                Write-RunLog "运行状态写入失败：$($_.Exception.Message)"
            }
            $scriptExitCode = 1
        }
    }
}
finally {
    if ($workerMutexAcquired) {
        try { $workerMutex.ReleaseMutex() } catch {}
    }
    if ($null -ne $workerMutex) {
        $workerMutex.Dispose()
    }
}
exit $scriptExitCode
