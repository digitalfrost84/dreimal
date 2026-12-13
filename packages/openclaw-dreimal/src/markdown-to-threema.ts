/**
 * Formats standard Markdown into clean Threema-friendly markup and chunks long replies.
 *
 * Official Threema (Android, iOS, Threema Web, and Dreimal WebGUI) supports ONLY:
 *   *bold*, _italic_, ~strikethrough~
 * Threema does NOT support backticks (`code` / ```fenced```), # headings, Markdown links,
 * horizontal rules, or pipe tables. This formatter strips/converts all unsupported Markdown
 * so raw syntax never leaks into chats.
 */

export type ThreemaFormattingMode = 'threema' | 'plain';

export interface MarkdownToThreemaOptions {
    readonly mode?: ThreemaFormattingMode;
}

const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+(?:\s*:?-{3,}:?\s*)?\|?\s*$/;

function splitTableRow(line: string): string[] {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map((cell) => cell.trim());
}

function convertMarkdownTables(text: string): string {
    const lines = text.split('\n');
    const out: string[] = [];
    let i = 0;

    while (i < lines.length) {
        if (
            i + 1 < lines.length &&
            lines[i].includes('|') &&
            TABLE_SEP_RE.test(lines[i + 1])
        ) {
            const headers = splitTableRow(lines[i]);
            i += 2;
            const rows: string[][] = [];
            while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
                rows.push(splitTableRow(lines[i]));
                i++;
            }
            for (const row of rows) {
                if (headers.length === 2 && row.length >= 2) {
                    const left = row[0] || '';
                    const right = row[1] || '';
                    out.push(right ? `• ${left}: ${right}` : `• ${left}`);
                } else {
                    const parts: string[] = [];
                    for (let c = 0; c < row.length; c++) {
                        const val = row[c];
                        if (!val) continue;
                        const hdr = headers[c];
                        parts.push(hdr ? `${hdr}: ${val}` : val);
                    }
                    if (parts.length > 0) {
                        out.push(`• ${parts.join(' · ')}`);
                    }
                }
            }
            continue;
        }
        out.push(lines[i]);
        i++;
    }

    return out.join('\n');
}

export function markdownToThreema(input: string, options: MarkdownToThreemaOptions = {}): string {
    if (!input) return '';
    const plain = options.mode === 'plain';

    const placeholders: string[] = [];
    const stash = (value: string): string => {
        const idx = placeholders.push(value) - 1;
        return `\u0000THREEMA_${idx}\u0000`;
    };

    let text = input.replace(/\r\n?/g, '\n');

    // 1. Strip fenced code block markers (```lang ... ``` / ~~~lang ... ~~~) while protecting contents
    text = text.replace(/^[ \t]*(?:```|~~~)[^\n]*\n([\s\S]*?)^[ \t]*(?:```|~~~)[ \t]*$/gm, (_m, body: string) => {
        const cleanBody = body.replace(/\n$/, '');
        return stash(cleanBody);
    });
    // Fallback for single-line fenced blocks like ```code```
    text = text.replace(/```([^`\n]+)```/g, (_m, body: string) => stash(body.trim()));

    // 2. Strip inline code backticks (`code` / ``code``) while protecting contents from formatting passes
    text = text.replace(/``([^`\n]+?)``/g, (_m, body: string) => stash(body.trim()));
    text = text.replace(/`([^`\n]+?)`/g, (_m, body: string) => stash(body));

    // 3. Protect escaped Markdown punctuation (\*, \_, \~, \`, \\)
    text = text.replace(/\\([*_~`\\[\]])/g, (_m, ch: string) => stash(ch));

    // 4. Convert Markdown tables to clean bullet lines before inline formatting
    text = convertMarkdownTables(text);

    // 5. Markdown images ![alt](url) and links [label](url) -> clean readable text
    text = text.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_m, alt: string, url: string) => {
        const cleanAlt = alt.trim();
        return cleanAlt ? `${cleanAlt} (${stash(url)})` : stash(url);
    });
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
        const cleanLabel = label.trim();
        return cleanLabel === url ? stash(url) : `${cleanLabel} (${stash(url)})`;
    });

    // 6. Protect bare URLs so underscores/tildes/asterisks inside URLs are never mangled
    text = text.replace(/https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*/g, (url) => stash(url));

    // 7. Remove Markdown horizontal rules (---, ***, ___)
    text = text.replace(/^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/gm, '');

    // 8. Headings (# Title) -> *Title* (strip nested bold markers so # **Title** doesn't become **Title**)
    text = text.replace(/^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm, (_m, rawTitle: string) => {
        const title = rawTitle
            .trim()
            .replace(/\*\*\*([^*]+?)\*\*\*/g, '$1')
            .replace(/\*\*([^*]+?)\*\*/g, '$1')
            .replace(/(?<![\p{L}\p{N}_])__([^_]+?)__(?![\p{L}\p{N}_])/gu, '$1')
            .trim();
        return plain ? title : stash(`*${title}*`);
    });

    // 9. Bullet lists (* item or - item) -> • item (prevents stray leading '*' from colliding with *bold*)
    text = text.replace(/^([ \t]*)[*-][ \t]+/gm, '$1• ');

    // 10. Blockquotes (> quote) -> » quote
    text = text.replace(/^>[ \t]?(.*)$/gm, '» $1');

    // 11. Bold+italic ***text*** or ___text___ -> *_text_*
    text = text.replace(/\*\*\*([^*\n]+?)\*\*\*/g, (_m, inner: string) => {
        const trimmed = inner.trim();
        if (!trimmed) return _m;
        return plain ? trimmed : stash(`*_${trimmed}_*`);
    });
    text = text.replace(/(?<![\p{L}\p{N}_])___([^_\n]+?)___(?![\p{L}\p{N}_])/gu, (_m, inner: string) => {
        const trimmed = inner.trim();
        if (!trimmed) return _m;
        return plain ? trimmed : stash(`*_${trimmed}_*`);
    });

    // 12. Bold **text** or __text__ -> *text* (stashed so the italic pass never mistakes them for italic)
    text = text.replace(/\*\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*\*/g, (_m, inner: string) =>
        plain ? inner : stash(`*${inner}*`),
    );
    text = text.replace(/(?<![\p{L}\p{N}_])__([^\s_\n](?:[^_\n]*?[^\s_\n])?)__(?![\p{L}\p{N}_])/gu, (_m, inner: string) =>
        plain ? inner : stash(`*${inner}*`),
    );

    // 13. Preserve native Threema single-asterisk *bold* (strip only in plain mode).
    // Converting *text* -> _text_ would corrupt agents writing native Threema *bold* directly;
    // italic works cleanly via _italic_ in both Markdown and Threema.
    text = text.replace(
        /(?<![\p{L}\p{N}*])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?![\p{L}\p{N}*])/gu,
        (_m, inner: string) => (plain ? inner : stash(`*${inner}*`)),
    );

    // 14. Strikethrough ~~text~~ -> ~text~ (Threema strikethrough)
    text = text.replace(/~~([^\s~\n](?:[^~\n]*?[^\s~\n])?)~~/g, (_m, inner: string) =>
        plain ? inner : stash(`~${inner}~`),
    );

    if (plain) {
        // Strip remaining native _italic_ / ~strike~ markers in plain mode
        text = text.replace(
            /(?<![\p{L}\p{N}_])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?![\p{L}\p{N}_])/gu,
            '$1',
        );
        text = text.replace(
            /(?<![\p{L}\p{N}~])~([^\s~\n](?:[^~\n]*?[^\s~\n])?)~(?![\p{L}\p{N}~])/gu,
            '$1',
        );
    }

    // 15. Restore stashed placeholders (multi-pass in case a bold span wrapped an inline code placeholder)
    for (let pass = 0; pass < 4 && text.includes('\u0000THREEMA_'); pass++) {
        text = text.replace(/\u0000THREEMA_(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? '');
    }

    // Collapse excessive blank lines produced by removed rules
    text = text.replace(/\n{3,}/g, '\n\n');

    return text.trim();
}

export function chunkThreemaText(text: string, limit: number = 3500): string[] {
    const clean = text.trim();
    if (!clean) return [];
    const maxLen = Math.max(200, limit);
    if (clean.length <= maxLen) return [clean];

    const chunks: string[] = [];
    let remaining = clean;

    while (remaining.length > maxLen) {
        let splitAt = remaining.lastIndexOf('\n\n', maxLen);
        if (splitAt < maxLen * 0.4) {
            splitAt = remaining.lastIndexOf('\n', maxLen);
        }
        if (splitAt < maxLen * 0.4) {
            splitAt = remaining.lastIndexOf(' ', maxLen);
        }
        if (splitAt < 1) {
            splitAt = maxLen;
        }
        chunks.push(remaining.slice(0, splitAt).trim());
        remaining = remaining.slice(splitAt).trim();
    }

    if (remaining.length > 0) {
        chunks.push(remaining);
    }
    return chunks;
}
