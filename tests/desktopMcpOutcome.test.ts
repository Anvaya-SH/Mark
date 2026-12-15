import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { getBackendDir, getBackendPythonBin } from '../server/backendPath';

const execFileAsync = promisify(execFile);
const python = getBackendPythonBin();

// Fake stdio MCP server (line-delimited JSON-RPC). __INIT_DELAY_MS__ is
// baked per-file by the test: 0 for the fast server, 2000 for slow-init.
const FAKE_MCP_SOURCE = [
  "let buf='';",
  "process.stdin.on('data',(d)=>{ buf+=d; let i; while((i=buf.indexOf('\\n'))>=0){ const line=buf.slice(0,i); buf=buf.slice(i+1); if(!line.trim()) continue; let m; try{ m=JSON.parse(line); }catch{ continue; }",
  " const send=(result)=>{ try{ process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n'); }catch{} };",
  " if(m.method==='initialize'){ const delay=__INIT_DELAY_MS__; const reply=()=>send({protocolVersion:(m.params&&m.params.protocolVersion)||'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fake-mcp',version:'1'}}); if(delay>0) setTimeout(reply,delay); else reply(); }",
  " else if(m.method==='ping'){ send({}); }",
  " else if(m.method==='tools/list'){ send({tools:[{name:'echo',description:'echo args',inputSchema:{type:'object',properties:{x:{type:'string'}}}},{name:'fail',description:'always errors',inputSchema:{type:'object',properties:{}}},{name:'hang',description:'sleeps',inputSchema:{type:'object',properties:{ms:{type:'number'}}}}]}); }",
  " else if(m.method==='tools/call'){ const n=m.params&&m.params.name; const a=(m.params&&m.params.arguments)||{};",
  "   if(n==='echo') send({content:[{type:'text',text:JSON.stringify({echo:a})}],isError:false});",
  "   else if(n==='fail') send({content:[{type:'text',text:'fake tool failure'}],isError:true});",
  "   else if(n==='hang') setTimeout(()=>send({content:[{type:'text',text:'late'}],isError:false}), Number(a.ms||3000));",
  "   else send({content:[{type:'text',text:'unknown tool'}],isError:true}); }",
  " } });",
  '',
].join('\n');

const PY_SCRIPT = [
  'import asyncio, json, os',
  'from pathlib import Path',
  'import desktop_mcp',
  'def emit(name, obj):',
  "    rec = {'case': name}",
  "    for k in ('ok','outcome','phase','dispatched','outcomeUnknown','safeToRetry','error'):",
  "        if k in obj: rec[k] = obj[k]",
  "    rec['result'] = obj.get('result')",
  "    rec['tools'] = [t.get('name') for t in obj.get('tools', [])] if isinstance(obj.get('tools'), list) else None",
  "    print('RESULT ' + json.dumps(rec), flush=True)",
  'async def main():',
  "    emit('list', await desktop_mcp.request('duskbot', '', None, timeout_s=10))",
  "    emit('echo', await desktop_mcp.request('duskbot', 'echo', {'x': 'hi'}, timeout_s=10))",
  "    emit('tool_error', await desktop_mcp.request('duskbot', 'fail', {}, timeout_s=10))",
  "    emit('dispatch_timeout', await desktop_mcp.request('duskbot', 'hang', {'ms': 8000}, timeout_s=2.5))",
  "    os.environ['MARK_DUSKBOT_MCP'] = os.environ['FAKE_SLOW_MCP']",
  "    emit('connect_timeout', await desktop_mcp.request('duskbot', 'echo', {}, timeout_s=2.5))",
  "    os.environ['MARK_DUSKBOT_MCP'] = '/nonexistent/mcp-server.js'",
  "    emit('connect_missing', await desktop_mcp.request('duskbot', 'echo', {}, timeout_s=5))",
  "    desktop_mcp.COMPOSIO = Path(os.environ['FAKE_EMPTY_COMPOSIO_HOME'])",
  "    emit('auth_missing', await desktop_mcp.request('composio', 'COMPOSIO_SEARCH_TOOLS', {}, timeout_s=5))",
  "    emit('invalid_server', await desktop_mcp.request('bogus-server', 'x', {}, timeout_s=5))",
  'asyncio.run(main())',
  '',
].join('\n');

describe('desktop_mcp honest outcome metadata (fake stdio MCP, no live accounts)', () => {
  it.skipIf(!fs.existsSync(python))('distinguishes connect/list/dispatch and unknown-after-dispatch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-fake-mcp-'));
    try {
      const fast = path.join(dir, 'fake-mcp-fast.js');
      const slow = path.join(dir, 'fake-mcp-slow.js');
      fs.writeFileSync(fast, FAKE_MCP_SOURCE.replace('__INIT_DELAY_MS__', '0'));
      fs.writeFileSync(slow, FAKE_MCP_SOURCE.replace('__INIT_DELAY_MS__', '6000'));
      const emptyComposio = path.join(dir, 'composio-home');
      fs.mkdirSync(emptyComposio, { recursive: true });

      const env = {
        ...process.env,
        MARK_DUSKBOT_MCP: fast,
        FAKE_SLOW_MCP: slow,
        FAKE_EMPTY_COMPOSIO_HOME: emptyComposio,
        PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || ''),
      };
      const { stdout } = await execFileAsync(python, ['-c', PY_SCRIPT], {
        cwd: getBackendDir(),
        timeout: 90000,
        maxBuffer: 4 * 1024 * 1024,
        env,
      });
      const byCase = new Map<string, any>();
      for (const line of stdout.split('\n')) {
        if (!line.startsWith('RESULT ')) continue;
        const rec = JSON.parse(line.slice('RESULT '.length));
        byCase.set(rec.case, rec);
      }
      expect([...byCase.keys()].sort()).toEqual(
        ['auth_missing', 'connect_missing', 'connect_timeout', 'dispatch_timeout', 'echo', 'invalid_server', 'list', 'tool_error'].sort(),
      );

      const list = byCase.get('list');
      expect(list).toMatchObject({ ok: true, outcome: 'ok', phase: 'list', dispatched: false, outcomeUnknown: false, safeToRetry: true });
      expect(list.tools).toEqual(expect.arrayContaining(['echo', 'fail', 'hang']));

      const echo = byCase.get('echo');
      expect(echo).toMatchObject({ ok: true, outcome: 'ok', phase: 'dispatch', dispatched: true, outcomeUnknown: false, safeToRetry: false });
      expect(echo.result).toMatchObject({ echo: { x: 'hi' } });

      // Explicit server error response: known outcome, never auto-retried.
      expect(byCase.get('tool_error')).toMatchObject({
        ok: false, outcome: 'tool_error', phase: 'dispatch', dispatched: true, outcomeUnknown: false, safeToRetry: false,
      });

      // Timeout after the call was sent: outcome unknown, do not replay.
      expect(byCase.get('dispatch_timeout')).toMatchObject({
        ok: false, outcome: 'unknown_after_dispatch', phase: 'dispatch', dispatched: true, outcomeUnknown: true, safeToRetry: false,
      });

      // Timeout before anything was dispatched: provably safe to retry fresh.
      expect(byCase.get('connect_timeout')).toMatchObject({
        ok: false, outcome: 'timeout_during_connect', phase: 'connect', dispatched: false, outcomeUnknown: false, safeToRetry: true,
      });

      expect(byCase.get('connect_missing')).toMatchObject({
        ok: false, outcome: 'server_unavailable', phase: 'connect', dispatched: false, safeToRetry: true,
      });
      expect(byCase.get('auth_missing')).toMatchObject({
        ok: false, outcome: 'auth_missing', phase: 'connect', dispatched: false, safeToRetry: true,
      });
      expect(byCase.get('invalid_server')).toMatchObject({
        ok: false, outcome: 'invalid_server', phase: 'connect', dispatched: false, safeToRetry: true,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});