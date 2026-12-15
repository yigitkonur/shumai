#!/usr/bin/env bun
import { loadEnvConfig } from '@shumai/core/src/env-loader'

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production')

const { runExternalSyncCli } = await import('@shumai/core/src/external-sync')

const exitCode = await runExternalSyncCli(process.argv.slice(2))
process.exit(exitCode)
