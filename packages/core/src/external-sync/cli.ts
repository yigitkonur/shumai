import * as fs from 'fs'
import * as path from 'path'
import { s3Service } from '../s3/s3'
import { ExternalS3Syncer } from './syncer'
import { externalSyncConfigSchema, type ExternalSyncConfig } from './types'

export interface ExternalSyncCliArgs {
  configPath?: string
  prefixes: string[]
  projectId?: string
  projectName?: string
  teamName?: string
  limit?: number
  batchSize?: number
  stateFile?: string
  resume: boolean
  dryRun: boolean
  json: boolean
  help: boolean
}

export function parseExternalSyncCliArgs(argv: string[]): ExternalSyncCliArgs {
  const parsed: ExternalSyncCliArgs = {
    prefixes: [],
    resume: false,
    dryRun: false,
    json: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]

    if (arg === '--help' || arg === '-h') {
      parsed.help = true
    } else if (arg === '--config' || arg === '-c') {
      parsed.configPath = next
      i++
    } else if (arg.startsWith('--config=')) {
      parsed.configPath = arg.slice('--config='.length)
    } else if (arg === '--prefix' || arg === '-p') {
      if (next) parsed.prefixes.push(next)
      i++
    } else if (arg.startsWith('--prefix=')) {
      parsed.prefixes.push(arg.slice('--prefix='.length))
    } else if (arg === '--project-id') {
      parsed.projectId = next
      i++
    } else if (arg.startsWith('--project-id=')) {
      parsed.projectId = arg.slice('--project-id='.length)
    } else if (arg === '--project-name') {
      parsed.projectName = next
      i++
    } else if (arg.startsWith('--project-name=')) {
      parsed.projectName = arg.slice('--project-name='.length)
    } else if (arg === '--team-name') {
      parsed.teamName = next
      i++
    } else if (arg.startsWith('--team-name=')) {
      parsed.teamName = arg.slice('--team-name='.length)
    } else if (arg === '--limit') {
      parsed.limit = next ? Number(next) : undefined
      i++
    } else if (arg.startsWith('--limit=')) {
      parsed.limit = Number(arg.slice('--limit='.length))
    } else if (arg === '--batch-size') {
      parsed.batchSize = next ? Number(next) : undefined
      i++
    } else if (arg.startsWith('--batch-size=')) {
      parsed.batchSize = Number(arg.slice('--batch-size='.length))
    } else if (arg === '--state-file') {
      parsed.stateFile = next
      i++
    } else if (arg.startsWith('--state-file=')) {
      parsed.stateFile = arg.slice('--state-file='.length)
    } else if (arg === '--resume') {
      parsed.resume = true
    } else if (arg === '--dry-run') {
      parsed.dryRun = true
    } else if (arg === '--json') {
      parsed.json = true
    }
  }

  return parsed
}

export function printExternalSyncUsage(): void {
  console.log(`Usage: shumai external-sync [options]

Incrementally index objects from an external read-only S3 bucket (EXTERNAL_RO_S3_*)
into Shumai without copying or mutating source objects.

Options:
  -c, --config <path>       Path to JSON sync config (prefixes, exclude rules, metadata fields & rules)
  -p, --prefix <prefix>     Prefix to sync (repeatable; overrides config prefixes when passed)
      --project-id <id>     Existing target project ID
      --project-name <name> Target project name (created if missing)
      --team-name <name>    Target team name (defaults to existing team)
      --limit <n>           Maximum non-excluded objects to ingest in this run (0 = unlimited)
      --batch-size <n>      DB upsert batch size (default: 500)
      --state-file <path>   Persist resumable continuation token and cumulative stats
      --resume              Resume from --state-file continuation token
      --dry-run             List and filter objects without writing to PostgreSQL
      --json                Output final sync report as JSON
  -h, --help                Show this help text
`)
}

export async function runExternalSyncCli(argv: string[]): Promise<number> {
  const args = parseExternalSyncCliArgs(argv)
  if (args.help) {
    printExternalSyncUsage()
    return 0
  }

  let baseConfig: Partial<ExternalSyncConfig> = {}
  let configBaseDir: string | undefined

  if (args.configPath) {
    const resolvedConfig = path.resolve(args.configPath)
    configBaseDir = path.dirname(resolvedConfig)
    const raw = fs.readFileSync(resolvedConfig, 'utf8')
    baseConfig = JSON.parse(raw) as Partial<ExternalSyncConfig>
  }

  const mergedConfig = externalSyncConfigSchema.parse({
    ...baseConfig,
    prefixes: args.prefixes.length > 0 ? args.prefixes : baseConfig.prefixes,
    projectId: args.projectId ?? baseConfig.projectId,
    projectName: args.projectName ?? baseConfig.projectName,
    teamName: args.teamName ?? baseConfig.teamName,
    batchSize: args.batchSize ?? baseConfig.batchSize,
  })

  const syncer = new ExternalS3Syncer(s3Service)
  const report = await syncer.sync(mergedConfig, {
    limit: args.limit,
    dryRun: args.dryRun,
    stateFile: args.stateFile,
    resume: args.resume,
    configBaseDir,
    onProgress: args.json
      ? undefined
      : (p) => {
          console.error(
            `[external-sync] prefix=${p.prefix} listed=${p.listedTotal} excluded=${p.excludedCount} kept=${p.nonExcludedCount} created=${p.createdCount} updated=${p.updatedCount} unchanged=${p.skippedUnchangedCount} elapsed=${(p.elapsedMs / 1000).toFixed(1)}s`,
          )
        },
  })

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      [
        `External S3 Sync ${report.dryRun ? '(DRY RUN) ' : ''}${report.completed ? 'COMPLETED' : 'PAUSED (LIMIT)'}`,
        `  Bucket:         ${report.bucket}`,
        `  Project:        ${report.projectName} (${report.projectId})`,
        `  Prefixes:       ${report.prefixes.join(', ')}`,
        `  Listed:         ${report.listedTotal} (dir markers: ${report.directoryMarkersSkipped})`,
        `  Excluded:       ${report.excludedCount}`,
        `  Non-excluded:   ${report.nonExcludedCount}`,
        `  Created:        ${report.createdCount}`,
        `  Updated:        ${report.updatedCount}`,
        `  Unchanged:      ${report.skippedUnchangedCount}`,
        `  Folders added:  ${report.foldersCreated}`,
        `  Metadata vals:  ${report.metadataValuesWritten}`,
        `  Errors:         ${report.errorsCount}`,
        `  Timing:         total=${report.timing.totalMs}ms s3List=${report.timing.s3ListMs}ms dbWrite=${report.timing.dbWriteMs}ms rollup=${report.timing.folderRollupMs}ms`,
        `  Throughput:     ${report.timing.objectsPerSec} listed/s | ${report.timing.nonExcludedPerSec} kept/s`,
        `  Safety audit:   externalWriteCalls=${report.safetyAudit.externalWriteCalls} externalDeleteCalls=${report.safetyAudit.externalDeleteCalls}`,
      ].join('\n'),
    )
  }

  return report.errorsCount > 0 ? 2 : 0
}
