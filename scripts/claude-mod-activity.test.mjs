// Exercise the actual interactive Mod without a CLI, home directory, network or model.
import { webcrypto as crypto } from 'node:crypto';
import { setImmediate } from 'node:timers';
import { TextEncoder } from 'node:util';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

// The CLI normally supplies a generated tsconfig. Load a fresh isolated module
// per terminal, without reading that config or importing the Claude test engine.
const source = readFileSync(new URL('../packages/claude-mod/src/register.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});

async function mockTerminal(version, submit = async ({ text }) => ({ text })) {
  const exports = {};
  runInNewContext(outputText, { exports, crypto, TextEncoder, URL });
  const { register } = exports;
  const listeners = new Map();
  register((name, ...args) => { listeners.set(name, args.at(-1)); return { catch() {} }; });
  const events = [];
  let tick;
  const commands = [];
  let state;
  const info = vi.fn(async () => ({ state }));
  const api = {
    session: { version: async () => ({ version }), id: async () => 'session', cwd: async () => '/tmp/mock', info },
    env: { get: async key => key === 'HOME' ? '/mock' : undefined },
    process: { run: async () => ({ exitCode: 1 }) },
    clock: { every: (_, cb) => { tick = cb; return 1; }, now: async () => 42 },
    fs: { read: async () => JSON.stringify({ url: 'ws://127.0.0.1:1', token: 'fake-token-for-test' }) },
    ui: { status: async () => {} }, command: { register: async () => {} }, prompt: { submit },
    http: { fetch: async (url, request) => {
      const { event } = JSON.parse(request.body);
      if (event) events.push(event);
      const body = url.endsWith('/hello') ? { ok: true, runtimeId: 'claude:session', generation: 'g' }
        : url.endsWith('/poll') ? { ok: true, commands: commands.splice(0) } : { result: 'accepted' };
      return { ok: true, status: 200, text: JSON.stringify(body) };
    } },
  };
  const fire = (name, event) => listeners.get(name)(api, event, async x => x);
  const poll = async next => { state = next; tick(); await new Promise(resolve => setImmediate(resolve)); };
  await fire('session.start', { isInteractive: true, surface: 'terminal' });
  await new Promise(resolve => setImmediate(resolve));
  return { fire, poll, commands, events, info };
}

describe('Claude interactive Mod observations', () => {
  it('reports only state transitions, not modal guesses or account information', async () => {
    const { events, poll, fire } = await mockTerminal('2.1.346');
    const wait = { status: 'waiting', waitingFor: 'dialog open' };
    await poll(wait); await poll(wait); await poll(undefined); await poll({ status: 'busy' }); await poll({ status: 'idle' });
    expect(events.filter(e => e.type === 'session.activity')).toEqual([
      { type: 'session.activity', ...wait }, { type: 'session.activity', status: 'busy' }, { type: 'session.activity', status: 'idle' },
    ]);
    const failure = { hook_event_name: 'StopFailure', session_id: 'session', error: 'authentication_failed', error_details: 'secret' };
    await fire('classic.*', { ...failure, agent_id: 'child' });
    await fire('classic.*', failure);
    expect(events.filter(e => e.type === 'turn.failure')).toEqual([{ type: 'turn.failure', authentication: true }]);
  });
  it('keeps old engines operational and never treats a queued receipt as the turn', async () => {
    const { info, commands, events, poll, fire } = await mockTerminal('2.1.332');
    commands.push({ commandId: 'bot:first', command: { type: 'user_message', text: 'worker text' } });
    await poll({ status: 'waiting' });
    expect(info).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'command.result', commandId: 'bot:first', ok: true }));
    await fire('turn.start', { text: 'other', turnId: 'other' });
    await fire('turn.start', { text: 'worker text', turnId: 'child', agentId: 'child' });
    await fire('turn.start', { text: 'worker text', turnId: 'first' });
    expect(events.filter(e => e.type === 'turn.start')).toEqual([
      { type: 'turn.start', turnId: 'other', startedAt: 42 },
      { type: 'turn.start', turnId: 'first', startedAt: 42, workerCommandId: 'bot:first' },
    ]);
  });
  it('identifies a main turn even before submit resolves', async () => {
    const terminal = await mockTerminal('2.1.346', async ({ text }) => {
      await terminal.fire('turn.start', { text, turnId: 'early' });
      return { text };
    });
    terminal.commands.push({ commandId: 'bot:first', command: { type: 'user_message', text: 'worker text' } });
    await terminal.poll({ status: 'idle' });
    expect(terminal.events.filter(e => e.type === 'turn.start' || e.type === 'command.result')).toEqual([
      expect.objectContaining({ type: 'turn.start', workerCommandId: 'bot:first', turnId: 'early' }),
      expect.objectContaining({ type: 'command.result', commandId: 'bot:first', ok: true }),
    ]);
  });
  it.each(['drop', 'throw'])('never replays or associates a failed submit (%s)', async failure => {
    const submit = vi.fn(async () => { if (failure === 'drop') return { drop: 'blocked' }; throw new Error('lost'); });
    const { commands, events, poll, fire } = await mockTerminal('2.1.333', submit);
    commands.push({ commandId: 'bot:first', command: { type: 'user_message', text: 'worker text' } });
    await poll(); await poll();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(expect.objectContaining({ type: 'command.result', ok: false, status: failure === 'drop' ? 'failure' : 'unconfirmed' }));
    await fire('turn.start', { text: 'worker text', turnId: 'manual' });
    expect(events.at(-1)).not.toHaveProperty('workerCommandId');
  });
});
