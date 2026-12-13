/**
 * Deterministic, provider-agnostic transcript disfluency cleanup for Dreimal dictation.
 *
 * Design goals:
 *  - Pull complexity into one pure, <1ms, zero-dependency module that serves EVERY STT provider
 *    (acting as a safety net behind native ASR cleanup like ElevenLabs `no_verbatim=true`,
 *    and as the primary filler remover for providers without native disfluency filtering).
 *  - Preserve the speaker's natural voice and colloquial phrasing ("nich", "so 'n", "halt",
 *    "Mega, mega, mega") — strip ONLY unambiguous hesitation sounds and repair punctuation/casing.
 *  - Zero false positives on German/English words ("um", "er", "eh", "Uhr", "ähnlich", "Öl", "Äs und Ös").
 */

export type TranscriptCleanupMode = 'clean' | 'verbatim';

export interface TranscriptCleanupOptions {
    readonly mode?: TranscriptCleanupMode;
    /** Optional language hint ('de', 'en', 'auto'). English "um" is only stripped when 'en'. */
    readonly language?: string;
}

// Pure hesitation sounds that are not ordinary German or English words.
// Explicitly excludes: "eh" (DE "sowieso"), "um" (DE preposition), "er" (DE pronoun), bare "ä"/"ö".
const UNIVERSAL_FILLER_PATTERN = '(?:äh+m*|öh+m*|uh+m*|eh+m+|erm+)';
const EN_FILLER_PATTERN = '(?:äh+m*|öh+m*|uh+m*|eh+m+|erm+|um+)';

// German clauses that require a comma before the conjunction when a comma-wrapped filler is removed.
const KEEP_COMMA_BEFORE =
    /^(?:dass|weil|aber|sondern|obwohl|obgleich|wenn|falls|damit|wobei|sodass|sobald|solange|indem|nachdem|bevor|während|ob|denn)\b/iu;

function capitalizeFirstLetter(text: string): string {
    return text.replace(/^([\s"'„(]*)(\p{Ll})/u, (_m, lead: string, ch: string) => `${lead}${ch.toLocaleUpperCase('de-DE')}`);
}

/**
 * Cleans hesitation fillers ("äh", "ähm", "öh", "öhm", "uh", "uhm", "ehm", "erm") and repairs
 * orphaned commas, spaces, and sentence-start capitalization.
 */
export function cleanTranscript(text: string, options: TranscriptCleanupOptions = {}): string {
    if (!text) return '';
    if (options.mode === 'verbatim') return text;

    const lang = (options.language ?? 'auto').trim().toLowerCase();
    const isEnglishOnly = lang === 'en' || lang.startsWith('en-');
    const filler = isEnglishOnly ? EN_FILLER_PATTERN : UNIVERSAL_FILLER_PATTERN;

    let out = text;

    // 1. Hesitation-bridged false-start repeat: "dass, ähm, dass" or "wir äh wir" -> keep single word.
    // Never touches intentional repeats without a filler in between ("Mega, mega, mega!").
    const bridgedRepeatRe = new RegExp(
        `(?<!\\p{L})(\\p{L}{2,})[,\\s]+${filler}[.,;:\\s]+(\\1)(?!\\p{L})`,
        'giu',
    );
    out = out.replace(bridgedRepeatRe, (match, first: string, second: string) => {
        // Preserve capitalization of the first occurrence (e.g. sentence start "Wir, äh, wir" -> "Wir").
        return first[0] === first[0]?.toLocaleUpperCase('de-DE') ? first : second;
    });

    // 2. Sentence-initial filler (start of text or right after sentence-ending punctuation . ! ?)
    // Captures whether the following word needs capitalization.
    const sentenceStartRe = new RegExp(
        `(^|[.!?]\\s+)${filler}(?:[,\\s]+|\\.\\.\\.\\s*)(?=\\p{L})`,
        'giu',
    );
    let prev: string;
    do {
        prev = out;
        out = out.replace(sentenceStartRe, (_m, boundary: string) => `${boundary}\u0000CAP\u0000`);
    } while (out !== prev);

    // 3. Comma-wrapped mid-sentence filler: ", äh," -> ", " before clause conjunctions, else " ".
    const commaWrappedRe = new RegExp(
        `,\\s*${filler}\\s*,\\s*(\\S+)?`,
        'giu',
    );
    out = out.replace(commaWrappedRe, (_m, nextWord?: string) => {
        if (!nextWord) return '';
        if (KEEP_COMMA_BEFORE.test(nextWord)) {
            return `, ${nextWord}`;
        }
        return ` ${nextWord}`;
    });

    // 4. Filler immediately before terminal or clause punctuation: ", äh." / " ähm?" -> "." / "?"
    const beforePunctRe = new RegExp(
        `(?:,\\s*|\\s+)${filler}(?=\\s*[.!?;:,])`,
        'giu',
    );
    out = out.replace(beforePunctRe, '');

    // 5. Filler right after a comma without closing comma: ", ähm das" -> ", das" or " das"
    const afterCommaRe = new RegExp(
        `,\\s*${filler}\\s+(\\S+)`,
        'giu',
    );
    out = out.replace(afterCommaRe, (_m, nextWord: string) => {
        if (KEEP_COMMA_BEFORE.test(nextWord)) {
            return `, ${nextWord}`;
        }
        return ` ${nextWord}`;
    });

    // 6. Remaining standalone filler tokens (start, middle, or end of text)
    const standaloneRe = new RegExp(`(?<!\\p{L})${filler}(?!\\p{L})`, 'giu');
    out = out.replace(standaloneRe, '');

    // 7. Apply deferred sentence-start capitalization markers
    out = out.replace(/\u0000CAP\u0000([\s"'„(]*\p{L})/gu, (_m, chunk: string) => capitalizeFirstLetter(chunk));
    out = out.replace(/\u0000CAP\u0000/g, '');

    // 8. Repair residual whitespace & punctuation artifacts
    out = out
        .replace(/\s+([,.!?;:])/g, '$1')
        .replace(/,\s*,+/g, ',')
        .replace(/([.!?])\s*,+/g, '$1')
        .replace(/^[,\s.;:]+/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

    // If stripping a leading standalone filler left a lowercase start where original started uppercase
    if (out.length > 0 && /^\p{Lu}/u.test(text.trimStart()) && /^\p{Ll}/u.test(out)) {
        out = capitalizeFirstLetter(out);
    }

    return out;
}
