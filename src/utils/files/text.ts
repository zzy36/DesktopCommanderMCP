/**
 * Text file handler
 * Handles reading, writing, and editing text files
 *
 * Binary detection is handled at the factory level (factory.ts) using isBinaryFile.
 * This handler only receives files that have been confirmed as text.
 *
 * TECHNICAL DEBT:
 * This handler is missing editRange() - text search/replace logic currently lives in
 * src/tools/edit.ts (performSearchReplace function) instead of here.
 *
 * For architectural consistency with ExcelFileHandler.editRange(), the fuzzy
 * search/replace logic should be moved here. See comment in src/tools/edit.ts.
 */

import fs from "fs/promises";
import path from "path";
import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import {
    FileHandler,
    ReadOptions,
    FileResult,
    FileInfo
} from './base.js';

// TODO: Centralize these constants with filesystem.ts to avoid silent drift
// These duplicate concepts from filesystem.ts and should be moved to a shared
// constants module (e.g., src/utils/files/constants.ts) during reorganization
const FILE_SIZE_LIMITS = {
    LARGE_FILE_THRESHOLD: 10 * 1024 * 1024,  // 10MB
    LINE_COUNT_LIMIT: 10 * 1024 * 1024,      // 10MB for line counting
} as const;

const READ_PERFORMANCE_THRESHOLDS = {
    DEEP_OFFSET_THRESHOLD: 1000,  // Past this line, find where it starts first
    SHORT_TAIL_LINES: 100,
    SHORT_TAIL_CHUNK_SIZE: 8192,
    TAIL_SCAN_LIMIT: 1024 * 1024, // Bound extra work before streaming a very long tail
    SCAN_CHUNK_SIZE: 64 * 1024,   // Line-boundary scans in either direction
} as const;

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * The line breaks read_file reads by (readline's): LF, CRLF as one break, and
 * a lone CR. True when a line ends between two adjacent code units: the bytes
 * of UTF-8 text (an LF or CR byte is never part of another character) or a
 * string's characters. `after` is -1 at the end of the text.
 */
function lineBreakBetween(before: number, after: number): boolean {
    return before === LINE_FEED || (before === CARRIAGE_RETURN && after !== LINE_FEED);
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const err = new Error('Read aborted') as NodeJS.ErrnoException;
        err.code = 'ABORT_ERR';
        throw err;
    }
}

/**
 * Text file handler implementation
 * Binary detection is done at the factory level - this handler assumes file is text
 */

async function closeReadlineInput(
    input: ReturnType<typeof createReadStream>,
    rl: ReturnType<typeof createInterface>,
    closed: Promise<void>
): Promise<void> {
    let cleanupError: unknown;
    try { rl.close(); } catch (error) { cleanupError = error; }
    try { input.destroy(); } catch (error) { cleanupError ??= error; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            closed,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error('Text read input did not close within 5 seconds')), 5000);
            })
        ]);
    } catch (error) {
        cleanupError ??= error;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
    if (cleanupError !== undefined) throw cleanupError;
}

export class TextFileHandler implements FileHandler {
    canHandle(_path: string): boolean {
        // Text handler accepts all files that pass the factory's binary check
        // The factory routes binary files to BinaryFileHandler before reaching here
        return true;
    }

    private async detectTextEncoding(filePath: string): Promise<'utf8' | 'utf16le'> {
        const fd = await fs.open(filePath, 'r');
        try {
            const bom = Buffer.alloc(2);
            const { bytesRead } = await fd.read(bom, 0, bom.length, 0);
            if (bytesRead === 2 && bom[0] === 0xff && bom[1] === 0xfe) {
                return 'utf16le';
            }
            return 'utf8';
        } finally {
            await fd.close();
        }
    }

    async read(filePath: string, options?: ReadOptions): Promise<FileResult> {
        const offset = options?.offset ?? 0;
        const length = options?.length ?? 1000; // Default from config
        const includeStatusMessage = options?.includeStatusMessage ?? true;

        // Binary detection is done at factory level - just read as text
        return this.readFileWithSmartPositioning(filePath, offset, length, 'text/plain', includeStatusMessage, options?.signal);
    }

    async write(path: string, content: string, mode: 'rewrite' | 'append' = 'rewrite'): Promise<void> {
        if (mode === 'append') {
            await fs.appendFile(path, content);
        } else {
            await fs.writeFile(path, content);
        }
    }

    async getInfo(path: string): Promise<FileInfo> {
        const stats = await fs.stat(path);

        const info: FileInfo = {
            size: stats.size,
            created: stats.birthtime,
            modified: stats.mtime,
            accessed: stats.atime,
            isDirectory: stats.isDirectory(),
            isFile: stats.isFile(),
            permissions: stats.mode.toString(8).slice(-3),
            fileType: 'text',
            metadata: {}
        };

        // For text files that aren't too large, count lines
        if (stats.isFile() && stats.size < FILE_SIZE_LIMITS.LINE_COUNT_LIMIT) {
            try {
                const encoding = await this.detectTextEncoding(path);
                let content = await fs.readFile(path, encoding);
                if (encoding === 'utf16le' && content.charCodeAt(0) === 0xfeff) {
                    content = content.slice(1);
                }
                const lineCount = TextFileHandler.countLines(content);
                info.metadata!.lineCount = lineCount;
            } catch (error) {
                // If reading fails, skip line count
            }
        }

        return info;
    }

    // ========================================================================
    // Private Helper Methods (extracted from filesystem.ts)
    // ========================================================================

    /**
     * Count lines in text content the way read_file reads them (lineBreakBetween).
     * A line break at the very end ends the last line; it doesn't start another.
     * Made static and public for use by other modules (e.g., writeFile telemetry in filesystem.ts)
     */
    static countLines(content: string): number {
        if (content === '') return 0;
        let lines = 1;
        for (let i = 1; i < content.length; i++) {
            if (lineBreakBetween(content.charCodeAt(i - 1), content.charCodeAt(i))) lines++;
        }
        return lines;
    }

    /**
     * Get file line count (for files under size limit)
     */
    private async getFileLineCount(
        filePath: string,
        signal?: AbortSignal,
        encoding: 'utf8' | 'utf16le' = 'utf8'
    ): Promise<number | undefined> {
        try {
            const stats = await fs.stat(filePath);
            if (stats.size < FILE_SIZE_LIMITS.LINE_COUNT_LIMIT) {
                let content = await fs.readFile(filePath, { encoding, signal });
                if (encoding === 'utf16le' && content.charCodeAt(0) === 0xfeff) {
                    content = content.slice(1);
                }
                return TextFileHandler.countLines(content);
            }
        } catch (error) {
            // If we can't read the file, return undefined
        }
        return undefined;
    }

    /**
     * Generate enhanced status message
     */
    private generateEnhancedStatusMessage(
        readLines: number,
        offset: number,
        totalLines?: number,
        isNegativeOffset: boolean = false
    ): string {
        if (isNegativeOffset) {
            if (totalLines !== undefined) {
                return `[Reading last ${readLines} lines (total: ${totalLines} lines)]`;
            } else {
                return `[Reading last ${readLines} lines]`;
            }
        } else {
            if (totalLines !== undefined) {
                const endLine = offset + readLines;
                const remainingLines = Math.max(0, totalLines - endLine);

                if (offset === 0) {
                    return `[Reading ${readLines} lines from start (total: ${totalLines} lines, ${remainingLines} remaining)]`;
                } else {
                    return `[Reading ${readLines} lines from line ${offset} (total: ${totalLines} lines, ${remainingLines} remaining)]`;
                }
            } else {
                if (offset === 0) {
                    return `[Reading ${readLines} lines from start]`;
                } else {
                    return `[Reading ${readLines} lines from line ${offset}]`;
                }
            }
        }
    }

    /**
     * Split text into lines while preserving line endings
     * Made static and public for use by other modules (e.g., readFileInternal in filesystem.ts)
     */
    static splitLinesPreservingEndings(content: string): string[] {
        if (!content) return [''];

        const lines: string[] = [];
        let currentLine = '';

        for (let i = 0; i < content.length; i++) {
            const char = content[i];
            currentLine += char;

            if (char === '\n') {
                lines.push(currentLine);
                currentLine = '';
            } else if (char === '\r') {
                if (i + 1 < content.length && content[i + 1] === '\n') {
                    currentLine += content[i + 1];
                    i++;
                }
                lines.push(currentLine);
                currentLine = '';
            }
        }

        if (currentLine) {
            lines.push(currentLine);
        }

        return lines;
    }

    /**
     * Read file with smart positioning for optimal performance
     */
    private async readFileWithSmartPositioning(
        filePath: string,
        offset: number,
        length: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        signal?: AbortSignal
    ): Promise<FileResult> {
        const stats = await fs.stat(filePath);
        const fileSize = stats.size;
        const encoding = await this.detectTextEncoding(filePath);
        const totalLines = fileSize < FILE_SIZE_LIMITS.LINE_COUNT_LIMIT
            ? await this.getFileLineCount(filePath, signal, encoding)
            : undefined;

        // Preserve the existing stream decoder and skip a UTF-16LE BOM.
        const streamEncoding = encoding === 'utf16le' ? encoding : undefined;
        const textStart = encoding === 'utf16le' ? 2 : undefined;
        if (offset < 0) {
            const requestedLines = Math.abs(offset);
            const start = fileSize >= FILE_SIZE_LIMITS.LARGE_FILE_THRESHOLD
                ? await this.findLastLinesStart(filePath, fileSize, requestedLines, encoding, signal)
                : textStart;
            return this.readFromEndWithReadline(
                filePath, requestedLines, mimeType, includeStatusMessage,
                totalLines, signal, streamEncoding, start
            );
        }

        if (encoding === 'utf8' && fileSize >= FILE_SIZE_LIMITS.LARGE_FILE_THRESHOLD &&
            offset > READ_PERFORMANCE_THRESHOLDS.DEEP_OFFSET_THRESHOLD) {
            return this.readFromDeepOffset(filePath, offset, length, mimeType, includeStatusMessage, totalLines, signal);
        }
        return this.readFromStartWithReadline(
            filePath, offset, length, mimeType, includeStatusMessage,
            totalLines, signal, streamEncoding, textStart
        );
    }

    /**
     * Locate a tail without decoding partial characters. UTF-8 line breaks are
     * single bytes. A BOM-marked UTF-16LE file must be scanned in whole code
     * units, so a 0x0a or 0x0d byte inside a different character never matches.
     * If the scan runs short or the file shrinks, stream from the start.
     */
    private async findLastLinesStart(
        filePath: string, size: number, n: number, encoding: 'utf8' | 'utf16le', signal?: AbortSignal
    ): Promise<number> {
        throwIfAborted(signal);
        const unit = encoding === 'utf16le' ? 2 : 1;
        const textStart = encoding === 'utf16le' ? 2 : 0;
        const fd = await fs.open(filePath, 'r');
        try {
            if (size % unit !== 0) return textStart;
            // Keep short tails cheap on slow disks. Larger requests use fewer reads.
            const shortTail = n <= READ_PERFORMANCE_THRESHOLDS.SHORT_TAIL_LINES;
            const buffer = Buffer.allocUnsafe(shortTail
                ? READ_PERFORMANCE_THRESHOLDS.SHORT_TAIL_CHUNK_SIZE
                : READ_PERFORMANCE_THRESHOLDS.SCAN_CHUNK_SIZE);
            const floor = Math.max(textStart, size - READ_PERFORMANCE_THRESHOLDS.TAIL_SCAN_LIMIT);
            let position = size;
            let breaks = 0;
            let after = -1; // Preserve CRLF across chunks and ignore the final terminator.
            let target = n;
            while (position > floor) {
                throwIfAborted(signal);
                const readSize = Math.min(buffer.length, position - floor);
                position -= readSize;
                const { bytesRead } = await fd.read(buffer, 0, readSize, position);
                throwIfAborted(signal);
                if (bytesRead !== readSize) return textStart;
                // readline may omit a final, incomplete UTF-8 sequence. For tails
                // previously read as a full stream, retain one look-behind line
                // when the final byte is non-ASCII. The ring keeps only n lines.
                if (after === -1 && unit === 1 && buffer[bytesRead - 1] >= 0x80 &&
                    (!shortTail || size === FILE_SIZE_LIMITS.LARGE_FILE_THRESHOLD)) {
                    target++;
                }
                for (let i = readSize - unit; i >= 0; i -= unit) {
                    const current = unit === 1 ? buffer[i] : buffer.readUInt16LE(i);
                    if (after !== -1 && lineBreakBetween(current, after) && ++breaks === target) {
                        // The existing ring buffer also handles newly appended lines.
                        return (await fd.stat()).size >= size ? position + i + unit : textStart;
                    }
                    after = current;
                }
            }
            return textStart;
        } finally {
            await fd.close();
        }
    }

    /**
     * Read from end using readline with circular buffer
     */
    private async readFromEndWithReadline(
        filePath: string,
        requestedLines: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        fileTotalLines?: number,
        signal?: AbortSignal,
        encoding?: BufferEncoding,
        start?: number
    ): Promise<FileResult> {
        const input = createReadStream(filePath, { signal, encoding, start });
        // Register before readline can consume/error, including asynchronous open failure.
        const closed = new Promise<void>((resolve) => input.once('close', () => resolve()));
        const rl = createInterface({ input, crlfDelay: Infinity });

        const buffer: string[] = new Array(requestedLines);
        let bufferIndex = 0;
        let totalLines = 0;

        let readFailed = false;
        try {
            for await (const line of rl) {
                buffer[bufferIndex] = line;
                bufferIndex = (bufferIndex + 1) % requestedLines;
                totalLines++;
            }
        } catch (error) {
            readFailed = true;
            throw error;
        } finally {
            try {
                await closeReadlineInput(input, rl, closed);
            } catch (error) {
                // Cleanup must not replace the original input/abort error.
                if (!readFailed) throw error;
            }
        }

        let result: string[];
        if (totalLines >= requestedLines) {
            result = [
                ...buffer.slice(bufferIndex),
                ...buffer.slice(0, bufferIndex)
            ].filter(line => line !== undefined);
        } else {
            result = buffer.slice(0, totalLines);
        }

        const content = includeStatusMessage
            ? `${this.generateEnhancedStatusMessage(result.length, -requestedLines, fileTotalLines, true)}\n\n${result.join('\n')}`
            : result.join('\n');

        return { content, mimeType, metadata: {} };
    }

    /**
     * Read from start/middle using readline. With `start`, reading begins at
     * that byte, where line `startLine` begins.
     */
    private async readFromStartWithReadline(
        filePath: string,
        offset: number,
        length: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        fileTotalLines?: number,
        signal?: AbortSignal,
        encoding?: BufferEncoding,
        start?: number,
        startLine: number = 0
    ): Promise<FileResult> {
        const input = createReadStream(filePath, { signal, encoding, start });
        // Register before readline can consume/error, including asynchronous open failure.
        const closed = new Promise<void>((resolve) => input.once('close', () => resolve()));
        const rl = createInterface({ input, crlfDelay: Infinity });

        const result: string[] = [];
        let lineNumber = startLine;

        let readFailed = false;
        try {
            for await (const line of rl) {
                if (lineNumber >= offset && result.length < length) {
                    result.push(line);
                }
                if (result.length >= length) break;
                lineNumber++;
            }
        } catch (error) {
            readFailed = true;
            throw error;
        } finally {
            try {
                await closeReadlineInput(input, rl, closed);
            } catch (error) {
                // Cleanup must not replace the original input/abort error.
                if (!readFailed) throw error;
            }
        }

        if (includeStatusMessage) {
            const statusMessage = this.generateEnhancedStatusMessage(result.length, offset, fileTotalLines, false);
            const content = `${statusMessage}\n\n${result.join('\n')}`;
            return { content, mimeType, metadata: {} };
        } else {
            const content = result.join('\n');
            return { content, mimeType, metadata: {} };
        }
    }

    /**
     * Read from a deep offset in a very large file: find the byte where line
     * `offset` starts, then read from there with readline
     */
    private async readFromDeepOffset(
        filePath: string,
        offset: number,
        length: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        fileTotalLines?: number,
        signal?: AbortSignal
    ): Promise<FileResult> {
        const start = await this.findLineStart(filePath, offset, signal);
        return this.readFromStartWithReadline(
            filePath, offset, length, mimeType, includeStatusMessage,
            fileTotalLines, signal, undefined, start, offset
        );
    }

    /**
     * Byte position where line `line` (0-based) starts, or the file size when
     * the file has fewer lines. Counts line breaks by lineBreakBetween in raw
     * bytes, which is much faster than reading lines.
     */
    private async findLineStart(filePath: string, line: number, signal?: AbortSignal): Promise<number> {
        if (line <= 0) return 0;
        const fd = await fs.open(filePath, 'r');
        try {
            const buffer = Buffer.alloc(READ_PERFORMANCE_THRESHOLDS.SCAN_CHUNK_SIZE);
            let position = 0;
            let breaks = 0;
            let previous = -1;

            for (;;) {
                throwIfAborted(signal);
                const { bytesRead } = await fd.read(buffer, 0, buffer.length, position);
                if (bytesRead === 0) return position;

                for (let i = 0; i < bytesRead; i++) {
                    const byte = buffer[i];
                    // A line break before this byte: the next line starts here
                    if (lineBreakBetween(previous, byte) && ++breaks === line) {
                        return position + i;
                    }
                    previous = byte;
                }
                position += bytesRead;
            }
        } finally {
            await fd.close();
        }
    }
}
