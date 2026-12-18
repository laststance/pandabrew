#!/usr/bin/env node
import { createCli } from './cli.ts'

const argv = process.argv.slice(2)
await createCli(argv).serve(argv)
