import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsNative from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const moduleUrl = process.env.LCM_TEXT_TEST_MODULE
  ? pathToFileURL(process.env.LCM_TEXT_TEST_MODULE).href
  : new URL('../dist/utils/files/text.js', import.meta.url).href;

export default async function runTests() {
  const { TextFileHandler } = await import(moduleUrl);
  const handler = new TextFileHandler();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lcm-own-read-close-'));
  const file = path.join(dir, '中文 O\'Brien.txt');
  const lines = ['alpha', ...Array(10000).fill('0123456789'.repeat(8)), 'omega'];
  const original = Buffer.from(lines.join('\n'));
  const checks = [];
  const originalFactory = fsNative.createReadStream;
  const createdStreams = [];
  const trackedFactory = (...args) => { const input=originalFactory(...args);createdStreams.push(input);return input; };
  fsNative.createReadStream=trackedFactory;syncBuiltinESMExports();
  async function releasedAndReplace(bytes = original) {
    assert.ok(createdStreams.every(input => input.closed && input.fd == null), 'every created input must be actually closed before return');
    if (process.platform === 'win32') {
      const py = [
        'import ctypes,sys,json',
        'k=ctypes.WinDLL("kernel32",use_last_error=True)',
        'k.CreateFileW.argtypes=[ctypes.c_wchar_p,ctypes.c_uint32,ctypes.c_uint32,ctypes.c_void_p,ctypes.c_uint32,ctypes.c_uint32,ctypes.c_void_p]',
        'k.CreateFileW.restype=ctypes.c_void_p',
        'k.CloseHandle.argtypes=[ctypes.c_void_p]',
        'h=k.CreateFileW(sys.argv[1],0x80000000,0,None,3,0x80,None)',
        'ok=h not in [None,ctypes.c_void_p(-1).value]',
        'err=ctypes.get_last_error()',
        'k.CloseHandle(h) if ok else None',
        'print(json.dumps({"exclusive":ok,"error":err}))',
        'sys.exit(0 if ok else 1)'
      ].join('\n');
      const output = execFileSync('python', ['-X', 'utf8', '-c', py, file], {encoding:'utf8',timeout:10000});
      assert.equal(JSON.parse(output).exclusive, true);
    }
    const replacement = file + '.replacement';
    await fs.writeFile(replacement, bytes);
    await fs.rename(replacement, file);
    assert.deepEqual(await fs.readFile(file), bytes);
  }
  async function success(name, action, bytes = original) {
    await fs.writeFile(file, bytes);
    await action();
    await releasedAndReplace(bytes);
    checks.push(name);
  }
  try {
    await success('truncated line read closes before return; repeat in same PID', async () => {
      for (let n=0;n<3;n++) {
        const r=await handler.read(file,{offset:0,length:1,includeStatusMessage:false});
        assert.equal(r.content,'alpha');
        await releasedAndReplace();
      }
    });
    await success('positive offset/length semantics retained',async () => {
      const r=await handler.read(file,{offset:2,length:3,includeStatusMessage:false});
      assert.equal(r.content,lines.slice(2,5).join('\n'));
    });
    await success('complete read closes and content unchanged',async () => {
      const r=await handler.read(file,{offset:0,length:lines.length+1,includeStatusMessage:false});
      assert.equal(r.content,original.toString());
    });
    await success('negative offset/tail unchanged',async () => {
      const r=await handler.read(file,{offset:-2,includeStatusMessage:false});
      assert.equal(r.content,lines.slice(-2).join('\n'));
    });
    const utf16=Buffer.concat([Buffer.from([255,254]),Buffer.from(lines.join('\r\n'),'utf16le')]);
    await success('UTF16 BOM truncated and tail semantics/close',async () => {
      assert.equal((await handler.read(file,{length:1,includeStatusMessage:false})).content,'alpha');
      await releasedAndReplace(utf16);
      assert.equal((await handler.read(file,{offset:-1,includeStatusMessage:false})).content,'omega');
    },utf16);
    // Direct private stream entry isolates async fs.open failure after stream creation.
    // No MCP external cancellation capability is claimed by these handler-level tests.
    await assert.rejects(handler.readFromStartWithReadline(path.join(dir,'missing.txt'),0,1,'text/plain',false),{code:'ENOENT'});
    checks.push('async input open error preserved; close settles without hang');
    await success('input error preserves original code and releases handle',async () => {
      fsNative.createReadStream=(...args) => {
        const input=trackedFactory(...args);
        input.once('data',()=>input.destroy(Object.assign(new Error('own injected read failure'),{code:'LCM_FIXTURE_ERROR'})));
        return input;
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(handler.readFromStartWithReadline(file,0,100000,'text/plain',false),{code:'LCM_FIXTURE_ERROR'});
      } finally {
        fsNative.createReadStream=trackedFactory;syncBuiltinESMExports();
      }
    });
    await success('existing handler AbortSignal during input releases handle',async () => {
      const abort=new AbortController();
      fsNative.createReadStream=(...args) => {
        const input=trackedFactory(...args);
        input.once('data',()=>abort.abort());
        return input;
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(handler.read(file,{length:100000,signal:abort.signal,includeStatusMessage:false}),{code:'ABORT_ERR'});
      } finally {
        fsNative.createReadStream=trackedFactory;syncBuiltinESMExports();
      }
    });
    console.log(JSON.stringify({status:'PASS',pid:process.pid,platform:process.platform,checks,fixture_only:true,external_MCP_abort_not_claimed:true}));
    return true;
  } finally {
    fsNative.createReadStream=originalFactory;syncBuiltinESMExports();
    await fs.rm(dir,{recursive:true,force:true});
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  runTests().catch(error=>{console.error(error);process.exitCode=1;});
}
