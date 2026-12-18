#!/usr/bin/env node
import {
  autoRouteMemories,
  captureMemorySignal,
  reviewMemoryItem,
  searchHistoryArchive
} from './router-core.mjs';
import { runFullIngest } from './ingestor.mjs';

const rawArgv = process.argv.slice(2);
const allowInnerFlag = rawArgv.includes('--allow-inner');
const positional = rawArgv.filter((arg) => arg !== '--allow-inner');
const [cmd, rawArg] = positional;
const parsedArgs = rawArg ? JSON.parse(rawArg) : {};
const args = {
  ...(parsedArgs && typeof parsedArgs === 'object' ? parsedArgs : {}),
  callerAllowInner: allowInnerFlag
};

if (cmd === 'route') {
  console.log(JSON.stringify(autoRouteMemories(args), null, 2));
} else if (cmd === 'search') {
  console.log(JSON.stringify(searchHistoryArchive(args), null, 2));
} else if (cmd === 'capture') {
  console.log(JSON.stringify(captureMemorySignal(args), null, 2));
} else if (cmd === 'review') {
  console.log(JSON.stringify(reviewMemoryItem(args), null, 2));
} else if (cmd === 'ingest') {
  console.log(JSON.stringify(runFullIngest({ callerAllowInner: allowInnerFlag }), null, 2));
} else {
  console.error('Usage: cli.mjs [--allow-inner] <route|search|capture|review|ingest> [JSON]');
  process.exit(1);
}
