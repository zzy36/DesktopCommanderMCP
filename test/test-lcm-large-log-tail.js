// Real text reads. No MCP credentials, network access or machine configuration.
import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextFileHandler } from '../dist/utils/files/text.js';
import { runIfMain } from './helpers/run-if-main.js';

export default async function runTests() {
    const dir = await mkdtemp(join(tmpdir(), 'lcm-tail-'));
    const reader = new TextFileHandler();
    let checks = 0;
    try {
        for (const encoding of ['utf8', 'utf16le']) {
            const wide = encoding === 'utf16le';
            const path = join(dir, encoding + '.log');
            const header = wide ? '\ufeff' : '';
            const line = 'sample'.padEnd(126, '.') + '\r\n';
            const block = Buffer.from(line.repeat(8192), encoding);
            const file = await open(path, 'wx');
            try {
                await file.writeFile(Buffer.from(header, encoding));
                for (let i = 0; i < (wide ? 6 : 12); i++) await file.writeFile(block);
            } finally {
                await file.close();
            }
            const size = 12 * 1024 * 1024 + (wide ? 2 : 0);
            const setSuffix = async text => {
                const fd = await open(path, 'r+');
                try {
                    await fd.truncate(size);
                    await fd.write(Buffer.from(text, encoding), 0, Buffer.byteLength(text, encoding), size);
                } finally {
                    await fd.close();
                }
            };
            const check = async (count, expected, status = true) => {
                const actual = await reader.read(path, { offset: -count, includeStatusMessage: status });
                const prefix = status ? '[Reading last ' + expected.length + ' lines]\n\n' : '';
                assert.equal(actual.content, prefix + expected.join('\n'));
                assert.equal(actual.mimeType, 'text/plain');
                assert.deepEqual(actual.metadata, {});
                checks++;
            };
            // U+010A and U+010D contain an LF or CR byte but are not line breaks.
            const rows = Array.from({ length: 241 }, (_, i) => i % 29 ? i + '-行-😀-Ċ-č' : '');
            for (const eol of ['\n', '\r', '\r\n']) {
                for (const end of ['', eol]) {
                    await setSuffix(rows.join(eol) + end);
                    for (const n of [1, 50, 100, 101, 200, 241]) await check(n, rows.slice(-n));
                }
            }
            // Put CR at the end of one block and LF at the start of the next.
            for (const [n, width] of [[2, 8192], [101, 65536]]) {
                const suffix = ['before', ...Array(n - 2).fill('y'), 'x'.repeat(width / (wide ? 2 : 1) - 1)];
                await setSuffix(suffix.join('\r\n'));
                await check(n, suffix, false);
            }
            await setSuffix('start\r\n\n\rend\r\n\r\n');
            await check(5, ['start', '', '', 'end', '']);
            // A single line exceeds the bounded reverse scan. The full stream
            // must still deliver every character, even with a very long line.
            const long = '字'.repeat(540000);
            await setSuffix('previous\n' + long);
            await check(2, ['previous', long], false);
            // A log can end mid-codepoint while the writer is appending.
            // Compare with the same streaming decoder on a small file.
            const suffix = Array.from({length: 202}, (_, i) => 'event-' + i).join('\n') + '\n';
            await setSuffix(suffix);
            const partial = await open(path, 'a');
            try { await partial.writeFile(Buffer.from([0xe2])); }
            finally { await partial.close(); }
            const sample = join(dir, encoding + '-sample.log');
            await writeFile(sample, Buffer.concat([Buffer.from(header + suffix, encoding), Buffer.from([0xe2])]));
            for (const count of [101, 200]) {
                const opts = { offset: -count, includeStatusMessage: false };
                assert.deepEqual(await reader.read(path, opts), await reader.read(sample, opts));
                checks++;
            }
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(reader.read(path, { offset: -200, signal: controller.signal }), {code:'ABORT_ERR'});
            checks++;
            await writeFile(path, header + 'α\r\nβ\rγ\n', encoding);
            assert.equal((await reader.read(path, {offset: -100})).content,
                '[Reading last 3 lines (total: 3 lines)]\n\nα\nβ\nγ');
            checks++;
        }
        console.log('TAIL_CONTRACT_PASS ' + checks);
        return true;
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}
runIfMain(import.meta.url, runTests);
