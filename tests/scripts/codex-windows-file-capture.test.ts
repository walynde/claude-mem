import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectFileChanges } from '../../scripts/codex-windows-file-capture.mjs';

const sessionId = '9c5089f2-4c8f-4630-8908-ed7c285aaf55';
const turnId = '3c1f642d-c268-4c0b-a60b-3e00f6cd9982';
const otherTurn = '22c1faac-dca7-4445-a255-5c8a07fb9769';
const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function row(type: string, payload: object) {
  return { type, payload };
}

function patchEvent(path: string, status = 'completed', eventTurn = turnId) {
  return row('event_msg', {
    type: 'item_completed',
    turn_id: eventTurn,
    item: {
      type: 'FileChange',
      status,
      changes: {
        [path]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-UNASSIGNED\n+Example: HARBOR-3912\n' },
      },
    },
  });
}

async function capture(buildRows: (directory: string) => object[]) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-file-capture-'));
  tempDirectories.push(directory);
  const transcript = join(directory, 'rollout.jsonl');
  const rows = [
    row('session_meta', { id: sessionId }),
    row('turn_context', { turn_id: turnId }),
    ...buildRows(directory),
  ];
  writeFileSync(transcript, rows.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return collectFileChanges(transcript, sessionId, turnId, directory, (text: string) => text.includes('<private>'));
}

const codeModeStart = row('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'call-test' });
const codeModeEnd = row('response_item', { type: 'custom_tool_call_output', call_id: 'call-test' });

test('captures the final native edit during the current Code Mode call', async () => {
  const edits = await capture((directory) => {
    const file = join(directory, 'example.md');
    return [
      codeModeStart,
      row('event_msg', {
        type: 'item_completed',
        turn_id: turnId,
        item: { type: 'FileChange', status: 'completed', changes: { [file]: { type: 'add', content: 'UNASSIGNED' } } },
      }),
      patchEvent(file),
      codeModeEnd,
    ];
  });
  expect([...edits.values()]).toEqual([{ path: 'example.md', action: 'update', added: 'Example: HARBOR-3912' }]);
});

test('ignores failed edits, other turns, paths outside the project, and the direct tool path', async () => {
  const edits = await capture((directory) => [
    patchEvent(join(directory, 'direct.md')),
    codeModeStart,
    patchEvent(join(directory, 'failed.md'), 'failed'),
    patchEvent(join(directory, 'other.md'), 'completed', otherTurn),
    patchEvent(join(directory, '..', 'outside.md')),
    codeModeEnd,
    patchEvent(join(directory, 'after.md')),
  ]);
  expect(edits.size).toBe(0);
});

test('skips file capture for a private turn', async () => {
  const edits = await capture((directory) => [
    row('event_msg', { type: 'user_message', message: '<private>private test</private>' }),
    codeModeStart,
    patchEvent(join(directory, 'example.md')),
    codeModeEnd,
  ]);
  expect(edits.size).toBe(0);
});
